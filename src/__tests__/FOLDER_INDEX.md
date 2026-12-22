# 📁 src/__tests__/ - 测试文件

## 架构说明

`storage/` 增加独立 Electron ABI 集成测试和打包冒烟入口，执行 `npm run test:storage`；不在宿主 Node 的 Vitest 中加载原生数据库驱动。

**职责**: 提供项目的单元测试、集成测试和属性测试

**特点**:
- 使用 Vitest 作为测试框架
- 使用 React Testing Library 进行组件测试
- 使用 fast-check 进行属性测试
- 覆盖主进程、渲染进程和共享代码

**依赖关系**:
- 测试 `main/`, `renderer/`, `shared/` 中的代码
- 不被其他模块依赖
- 独立运行

---

## 📂 文件清单

### 测试文件

| 文件 | 职责 | 测试对象 |
|------|------|--------|
| **setup.ts** | 测试环境配置 | Vitest 配置 |
| **peer-adoption.test.ts** | 采纳清单安全边界回归 | 请求修复、集中备份保留与迁移、凭据剔除、overflow 分类、元数据解析、更新安装前校验 |
| **window-health-manager.test.ts** | 主窗口渲染健康回归测试 | 开发/预览/打包页面选择、开发地址边界、崩溃/无响应有界恢复、稳定期预算重置与错误页重试 |
| **app-error-boundary.test.tsx** | React 根错误边界回归测试 | 未捕获渲染异常显示可恢复状态并触发重载操作 |
| **site-settings-dialog.test.tsx** | 站点设置弹窗回归测试 | 仅站点刷新设置、按脏状态提交与取消不保存 |
| **example.test.ts** | 示例测试 | 测试模板 |
| **schemas.test.ts** | Schema 验证测试 | Zod Schema |
| **token-service.test.ts** | TokenService / ApiService 的 site_type 驱动回归测试 | API Key 原始值保留、超时/TLS 浏览器回退、NewAPI 批量明文 key 兼容、API Key 分组异常、显式 `site_type` 覆盖 URL 反查、Unauthorized envelope 登录过期识别、账户基础信息刷新在浏览器 token 无效时重建 access_token、签到端点按 `site_type` 选择、模型响应非对象/直接数组容错、NewAPI 空模型端点恢复、同日手动签到完成状态刷新保留、sub2api 端点适配、旧站点 `site_type` 首检写回 |
| **browser-login-flow.test.ts** | 浏览器登录流与会话传输回归测试 | 登录浏览器模式、账户级 token 重试、Profile 列表/绑定 IPC、Sub2API 浏览器 JWT 续期、Cookie/UA 投影、Electron Session POST 与同源串行锁 |
| **api-service-browser-session.test.ts** | ApiService 浏览器会话回退测试 | Bot HTML 转主进程会话请求、页面内 fetch 禁用、挑战有界重试、POST body 与 JSON 401/403 分流、AnyRouter 仅模型刷新 |
| **useCheckIn.test.ts** | useCheckIn Hook 回归测试 | 空检测缓存时按保存的站点/账户配置签到、AnyRouter 缓存缺失时记录签到完成、一键签到跳过 `unavailable` 分组、账户级签到透传 `accountId`、手动签到完成状态仅更新运行时缓存 |
| **site-type-detector.test.ts** | 站点类型自动识别测试 | title、HTML 标记、`/api/status`、Sub2API 公开设置和未登录响应 |
| **site-editor.test.tsx** | SiteEditor 回归测试 | 手动保存站点类型、智能添加回填识别类型、智能/手动认证来源和已有站点隔离账户保存 |
| **groupStyle.test.tsx** | 分组样式测试 | groupStyle 工具 |
| **useSiteGroups.test.ts** | Hook 测试 | useSiteGroups Hook |
| **webdav-config.test.ts** | WebDAV 配置测试 | WebDAV 配置 |
| **unified-config-manager.test.ts** | 配置恢复与持久化回归测试 | 损坏恢复、原子保存、客户端模式/模型/钉住重载、全局固定模型保存与重复匹配校验、保存失败和并发回滚隔离、路由状态恢复 |
| **atomic-json.test.ts** | 原子 JSON 工具测试 | 原子写入、缺失文件默认值、normalize 读取、失败临时文件清理、同目标串行写入和 Windows final rename 临时错误重试、孤儿 .tmp 清理 |
| **atomic-json-fsync.test.ts** | 原子写入 fsync 持久性测试 | rename 前 fsync 临时文件（默认开启）、sync:false 跳过；独立成文件避免与 rename 重试 mock 互相污染 |
| **storage-manifest.test.ts** | 应用存储清单测试 | 本地存储 owner/path/retention/cap/备份边界、portable 仅含 config+custom-cli、受保护浏览器状态不变更约束 |
| **app-storage-bundle.test.ts** | 应用存储配置包测试 | portable 2 文件纳入、full-manifest 含 custom-cli、排除 browser、portable 恢复保留本地未托管文件（如旧 credit-settings）、full-manifest 清理缺失 runtime、legacy config-only 保留 sidecar |
| **browser-profile-reconcile.test.ts** | 浏览器 Profile 管理测试 | 历史 manual 账户原地绑定主 Profile、同站 Profile 重复占用拦截，以及恢复后按旧 slot-N 重建目录并重写路径 |
| **backup-manager.test.ts** | 本地备份管理测试 | 自动备份节流、内容去重、强制备份与保留数量 |
| **migrate-config-v224-to-v301-script.test.ts** | 配置迁移脚本测试 | v2.1.24 config 拆分为 clean config、runtime-cache 与 route state，重复运行保留已有 state |
| **endpoint-test-service.test.ts** | 端点测试服务回归 | 三协议原生请求、直接上游 URL/鉴权/代理、禁止导入路由通道/代理/target-lock、路由状态不变、Key 分组模型、简短错误、托管/直连解析与 `testedAt` 持久化 |
| **upstream-credential-resolver.test.ts** | 中性上游凭证解析回归 | 直连 Key 身份、托管账户归属、脱敏 Key 补全与持久化，不触碰路由运行态 |
| **endpoint-test-panel.test.tsx** | 端点测试 UI 回归 | 三卡常驻展开、Key 分组/全部模型切换、独立选择、最新时间恢复与成功/失败显示 |
| **route-model-registry-service.test.ts** | 路由模型注册表服务测试 | 手工/显式 override display item、来源扫描不自动生成重定向、厂商优先级、canonical 映射与四种 CLI 可用的自定义 CLI 来源 |
| **route-model-grouping.test.ts** | 重定向自动归组与收录测试 | 型号/版本边界、同名跨站点扩展及手动排除 |
| **route-proxy-service.test.ts** | 路由代理调度回归测试 | 全局固定模型跨客户端分流与会话隔离、协议转换、Responses 亲和、Conversations API 前置拒绝、客户端取消、上游失败分类记账与流式校验、request_fatal 负缓存指纹、全局尝试预算 |
| **route-proxy-access.test.ts** | 局域网来源策略测试 | 私有子网与掩码、本机、映射 IPv4、公网/IPv6/未知来源拒绝、网卡读取失败关闭、本机 URL |
| **route-proxy-lifecycle.test.ts** | 代理监听生命周期测试 | 并发启动、启动中停止、交错重启、端口冲突恢复与残留连接关闭、局域网切换与伪造来源头拒绝 |
| **route-store.test.ts** | 路由服务器状态测试 | 启停同步缓存配置、过期运行状态响应隔离与失败后的状态回读 |
| **route-handlers.test.ts** | 路由 IPC 配置投影回归 | 固定模型卡片创建后，经真实 IPC 配置返回、后台轮询及完整刷新仍保留 |
| **route-upstream-forwarder.socket.test.ts** | 上游转发器真实 socket 集成测试 | 本地上游 + 本地代理走 Node 传输：SSE 跨 chunk 分帧透传与 usage 提取、上游中途断连补发 `event: error`、非流式 JSON 缓冲 |
| **route-upstream-failure.test.ts** | 上游失败分类器单测 | 分类顺序与配额优先级、确证禁用原因解析、Retry-After 解析、留存排序、类别到 outcome 的映射 |
| **route-session-binding-service.test.ts** | 会话-通道绑定侧车单测 | 持久化往返、未落盘先可读、TTL 与条数上限、instance/profile 清理、损坏文件降级 |
| **route-session-ordinal.test.ts** | 会话编号规则单测 | 按客户端分组编号、跨客户端独立、关闭会话后既有编号不漂移、并列确定性 |
| **priority-table-status.test.ts** | 优先级表状态派生单测 | 剩余时长格式化、价格与暂停分离、部分暂停聚合与原因平票的确定性 |
| **protocol-sse-transformer.test.ts** | 增量协议 SSE 转换测试 | 六方向协议转换、UTF-8/字节分片、工具调用、usage、错误与缺失 terminal |
| **route-state-affinity-service.test.ts** | Stateful 资源亲和 sidecar 回归测试 | profile/site/account/API Key 清理与不暴露资源标识的分类摘要 |
| **cli-protocol-adapter.test.ts** | CLI 协议适配器请求/响应转换测试 | Claude/Codex 源 CLI 与 Anthropic Messages / OpenAI Chat Completions / OpenAI Responses 目标协议之间的 text/tool_use/tool_result/function_call/tool_choice 双向转换，覆盖流式 SSE 与非流式 JSON 矩阵及无损能力拒绝 |
| **anyrouter-timeout.test.ts** | AnyRouter 站点识别测试 | `Any Router` / `AnyRouter` / 分隔符变体归一化命中，带额外前后缀的站点名不误判 |
| **anyrouter-rewriter.test.ts** | AnyRouter 协议处理测试 | Claude Code 指纹改写、Codex 原生 Responses 补齐 metadata.user_id、Google/Gemini GenerateContent 原生透传 |
| **electron-fetch.test.ts** | Electron 网络工具测试 | 上游代理 URL 归一化、受限请求头过滤、raw/streaming 响应空闲超时与首包/活跃流分段超时 |
| **http-client.test.ts** | HTTP 客户端测试 | 开发与打包所有请求入口统一走 Electron net，状态码策略、代理、取消、流式回调与无 Electron 环境回退 |
| **route-rule-engine.test.ts** | 路由规则引擎回归测试 | canonical-only 模型匹配与规则优先级排序 |
| **cli-compat-handlers.test.ts** | CLI 配置 IPC 回归测试 | 托管站点 CLI 配置保存与本地配置文件读写 |
| **webdav-manager.test.ts** | WebDAV 管理器测试 | WebDAVManager 类 |
| **update-service.test.ts** | 更新服务测试 | 版本逻辑与真实 UpdateService 的平台、架构安装包选择 |
| **local-api-key-service.test.ts** | 本地密钥持久化测试 | 并发增删、保存失败恢复、拉取期间删除和换密钥清理模型 |
| **auto-refresh.property.test.ts** | 自动刷新属性测试 | 自动刷新逻辑 |
| **cli-config-generator.property.test.ts** | CLI 配置生成测试 | CLI 配置生成、端点选择、OpenCode 直连多协议思考参数及无硬编码思考默认的三路受管 Provider |
| **custom-cli-config-editor-dialog.test.tsx** | 直连 CLI 编辑内容回归测试 | 四种 CLI 分区、配置保存、预览/应用、上游协议与手动模型；OpenCode / Grok Build 保留配置但不调用模型探测 |
| **custom-cli-config-store.test.ts** | 自定义 CLI 配置 Store 回归测试 | 拉取模型后清理旧 Base URL/API Key 遗留的 CLI 使用模型，并保留 `manualModels` 手动模型 |
| **custom-cli-config-handlers.test.ts** | 自定义 CLI 配置 IPC 回归测试 | 保存自定义 CLI 配置后同步路由模型 registry，并在同步失败时暴露错误 |
| **custom-cli-config-service.test.ts** | 直连接入点协议迁移测试 | 唯一旧协议迁移及冲突待确认 |
| **custom-cli-model-service.test.ts** | 直连配置模型 URL 选择测试 | 模型 URL 为空时回退 Base URL，非空时使用独立模型端点 |
| **config-file-profile-service.test.ts** | 配置方案、目标目录协议、独立凭证、文件事务与对话路径测试 | 内置模板、DSH 旧凭证迁移/YAML 事务/备份兼容、模型域、Key 轮换、profile affinity 清理、revision/路径冲突、回滚和增量扫描 |
| **config-profiles-section.test.tsx** | 配置文件卡片区 UI 刷新回归测试 | DSH 专用设置/恢复预览/旧会话迁移、整卡点击编辑、卡片按钮隔离、徽章、删除确认、模型范围、本地保存、行级 diff 与内置模板恢复 |
| **route-session-service.test.ts** | RouteInstance 身份与生命周期测试 | 三元键、DSH 原生/兼容标识及异常拒绝、原生元数据、歧义拒绝、ARMED 认领、父子关联、生命周期、对话结束即回收、闲置兜底与钉住归档保护 |
| **dsh-session-projection.test.ts** | DSH 回合结束信号测试 | 回合进行中/已结束/排队输入、缺失与损坏投影、路径逃逸拒绝、mtime 变化后重读 |
| **dsh-integration-service.test.ts** | DSH 接入服务测试 | 注释/!!js 保留式 YAML 合并、按 id 幂等、模型目录同步与回退、凭据 refs 合并、两处会话引用迁移、回滚与外部改动保护 |
| **route-session-activity-service.test.ts** | 会话活动 sidecar 测试 | 合并写入、重启 hydrate、TTL 与容量限制 |
| **route-session-section.test.tsx** | 会话路由卡片界面回归测试 | 固定三列横向滚动、仅模型/思考强度预创建、会话级运行范围、只读 Session ID、展示别名和显式关闭 |
| **agent-logo.test.tsx** | Agent 产品 Logo 映射回归测试 | Claude Code、Codex、OpenCode、Grok Build、Pi、ZCode 与未知灰色占位 |
| **route-history-service.test.ts** | History 请求端点分轨测试 | 跨 CLI/协议按规范化端点合并、固定标签顺序与旧数据未知端点归组 |
| **app-data-events.test.ts** | 主进程数据变更广播回归测试 | 跳过已销毁窗口/webContents、吞掉 Electron disposed-frame 竞态错误并保留非预期 send 失败日志 |
| **unified-cli-config-dialog.test.tsx** | 托管 CLI 编辑内容回归测试 | 四种 CLI 常驻配置、分组模型、协议、折叠预览与应用 |
| **filter-model-logs.property.test.ts** | 日志过滤属性测试 | 日志过滤逻辑 |
| **unified-cli-config.property.test.ts** | 统一 CLI 配置测试 | 四种内置 CLI 的启用、持久化、图标状态和可应用配置过滤 |
| **useAutoRefresh.property.test.ts** | 自动刷新 Hook 测试 | useAutoRefresh Hook |
| **useDataLoader.test.ts** | 数据加载 Hook 回归测试 | 启动缓存加载将账户级 CLI 配置回填到 `siteName::accountId` card key，站点级仅作无账户 legacy fallback |
| **theme-system-redesign.test.tsx** | 主题系统重设计测试 | 4 主题模式切换、旧主题值迁移 |
| **overlay-family-redesign.test.tsx** | Overlay 家族重设计测试 | modal 与 drawer 的统一 chrome 标记，以及内嵌 CLI 内容不生成嵌套 overlay |
| **data-overview-page.test.tsx** | 数据总览页回归测试 | 首页总览 KPI、站点榜单、规则解释、异常请求、快照趋势，以及路由趋势 `24h` / `7d` 部分数据窗口下的完整 X 轴与前置空桶绘制规则、请求量/成功率双纵轴刻度与参考线 |
| **route-analytics-service.test.ts** | 路由分析服务回归测试 | 请求日志 token/cache token 字段、站点/账户/API Key 对象级 token 聚合 |
| **route-workbench-redesign.test.tsx** | Route 页面重设计测试 | route 页配置与重定向；覆盖 local-route profile 独立 Key 生成/轮换、亲和映射预览确认清理及模型重定向交互 |
| **sites-page-redesign.test.tsx** | 站点页重设计测试 | 多列列头、内联排序、高频动作、接入点详情、History 端点切换与成功率渐变、直连配置、名称使用系统浏览器及行内控件回归 |
| **logs-page.test.tsx** | 日志页回归测试 | 路由日志 Agent 动态筛选与 Logo、逐条 push、状态码、失败详情、Token 双行布局/列宽、按次参考金额与直连配置显示 |
| **toast-store.test.ts** | Toast Store 回归测试 | 可见队列上限、事件历史记录与清理 |
| **close-behavior-manager.property.test.ts** | 窗口关闭行为测试 | CloseBehaviorManager 设置持久化、对话框显示条件与设置面板偏好映射 |
| **config-detection.property.test.ts** | 配置检测属性测试 | ConfigDetectionService |
| **cli-config-test-models.test.ts** | CLI 配置模型字段归一化 | CLI 配置归一化 |
| **config-field-crypto.test.ts** | 配置字段加解密 | AES-256-GCM 字段级加解密与兼容 |
| **customCliRouteId.test.ts** | 自定义 CLI 路由 ID | 合成 site/account/apiKey ID 与反解 |
| **group-label.test.ts** | 分组标签规范化 | 数字前缀到圆圈数字 |
| **dev-script-orchestrator.test.ts** | 开发脚本编排 | `scripts/dev*.cjs` 进程编排与清理 |
| **dsh-integration-service.test.ts** | DSH 接入服务 | patch 合并、凭据写入、回滚按 id 撤销、会话迁移、模型来源匹配 |
| **route-stats-service.test.ts** | 路由路径状态机 | 三态熔断、站点级熔断与通道统计 |
| **route-latency.test.ts** | 延迟分位数 | `computeLatencyPercentiles` 桶估算 |
| **routeTtfb.test.ts** | 首字时间分位数 | `computeFirstBytePercentiles` |
| **routeLogAxis.test.ts** | 首字响应轴 | `createSegmentedResponseTimeScale` 分段映射 |
| **routeSankey.test.ts** | 模型→通道 Sankey | `buildRouteSankeyGraph` Top-N 与合并 |
| **routeScatter.test.ts** | 通道散点 | `buildRouteScatterPoints` 聚合与防重叠布局 |
| **routeScopeFilter.test.ts** | 路由 scope 过滤 | `filterBucketsByScope` |
| **site-daily-stats.test.ts** | 站点每日统计 | 快照聚合为趋势序列 |
| **site-sort-compat.test.ts** | 站点排序兼容 | 旧排序字段兼容 |
| **app-primitive-entrypoints.test.tsx** | 原语入口一致性 | `App*` 桶文件导出与入口 |
| **app-shell-redesign.test.tsx** | 壳层重设计 | 侧边栏、页面标题与 Header 操作槽位 |
| **control-primitives.test.tsx** | 控件原语契约 | `AppSwitch` |
| **state-primitives.test.tsx** | 状态原语契约 | `LoadingState` / `ErrorState` |
| **streaming-protocol-validator.test.ts** | 流式协议校验 | 增量 SSE 帧/生命周期/usage 校验 |
| **test-environment-alert.test.ts** | 测试环境告警 shim | 测试环境下告警降噪 |
| **theme-visual-consistency.test.tsx** | 主题视觉一致性 | 四套预设下 token 与组件视觉一致 |
| **vitest-config-format.test.ts** | Vitest 配置格式 | `vitest.config.mts` 结构约束 |
| **codex-official-api-detection.property.test.ts** | Codex 官方 API Key 检测测试 | isOfficialOpenAIApiKey 函数 |
| **theme-token-contract.property.test.tsx** | 主题 token 合约属性测试 | 浅/暗双主题模式、主题归一化、中性 token、AppButton 主题接线 |
| **app-button.property.test.tsx** | AppButton 原语属性测试 | AppButton 样式、交互、状态 |
| **card-primitive-compatibility.property.test.tsx** | 卡片原语兼容属性测试 | 以 `AppCard` 契约为主，覆盖样式、交互、状态 |
| **input-primitive-compatibility.property.test.tsx** | 输入原语兼容属性测试 | `AppInput` / `AppSearchInput` 的样式、交互、状态 |
| **app-modal.property.test.tsx** | AppModal 原语属性测试 | AppModal 样式、交互、语义标记 |
| **data-table-compatibility.property.test.tsx** | 表格原语兼容属性测试 | `DataTable` 的样式、交互、状态 |
| **responsive-layout.property.test.tsx** | 响应式布局属性测试 | 覆盖响应式布局系统、最小窗口尺寸、响应式间距、内容溢出处理 |
| **design-system-accessibility.property.test.tsx** | 产品级无障碍性属性测试 | 覆盖文本对比度、焦点指示器、键盘导航、ARIA 属性、屏幕阅读器支持 |
| **primitive-performance.property.test.tsx** | 性能优化属性测试 | 覆盖 GPU 加速动画、模糊效果优化、动画帧率、首屏渲染时间 |
| **ui-functional-preservation.property.test.tsx** | 原语功能保持属性测试 | 覆盖按钮点击处理器、数据显示逻辑、表单验证逻辑、状态管理、API 调用、键盘导航 |
| **app-icon-compatibility.property.test.tsx** | 图标原语兼容属性测试 | 覆盖 `AppIcon` / `AppIconButton` 与 `.app-icon*` 类名契约 |
| **primitive-visual-regression.test.tsx** | 视觉回归测试 | 覆盖兼容原语导出的快照测试、CSS 类名验证、ARIA 属性验证 |

---

## 🧪 测试类型

### 单元测试

**职责**: 测试单个函数或类的功能

**示例**:
```typescript
// src/__tests__/schemas.test.ts
import { SiteSchema } from '../shared/schemas';

describe('SiteSchema', () => {
  it('should validate valid site', () => {
    const site = {
      id: '1',
      name: 'Test Site',
      baseUrl: 'https://api.test.com',
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    
    expect(() => SiteSchema.parse(site)).not.toThrow();
  });

  it('should reject invalid site', () => {
    const site = {
      id: '1',
      name: 'Test Site',
      baseUrl: 'invalid-url'
    };
    
    expect(() => SiteSchema.parse(site)).toThrow();
  });
});
```

### 集成测试

**职责**: 测试多个模块之间的交互

**示例**:
```typescript
// src/__tests__/webdav-manager.test.ts
import { WebDAVManager } from '../main/webdav-manager';

describe('WebDAVManager', () => {
  let manager: WebDAVManager;

  beforeEach(() => {
    manager = new WebDAVManager(mockConfig);
  });

  it('should upload backup', async () => {
    const result = await manager.uploadBackup();
    expect(result.success).toBe(true);
  });

  it('should download backup', async () => {
    const result = await manager.downloadBackup();
    expect(result.success).toBe(true);
  });
});
```

### 属性测试

**职责**: 使用随机数据测试函数的属性

**示例**:
```typescript
// src/__tests__/cli-config-generator.property.test.ts
import fc from 'fast-check';
import { generateConfig } from '../renderer/services/cli-config-generator';

describe('CLI Config Generator - Property Tests', () => {
  it('should generate valid config for any site', () => {
    fc.assert(
      fc.property(
        fc.record({
          id: fc.string(),
          name: fc.string(),
          baseUrl: fc.webUrl()
        }),
        (site) => {
          const config = generateConfig(site, 'claude-code');
          expect(config).toHaveProperty('tool');
          expect(config).toHaveProperty('enabled');
        }
      )
    );
  });
});
```

### 组件测试

**职责**: 测试 React 组件的渲染和交互

**示例**:
```typescript
// src/__tests__/components/SiteCard.test.tsx
import { render, screen } from '@testing-library/react';
import { SiteCard } from '../renderer/components/SiteCard';

describe('SiteCard', () => {
  it('should render site information', () => {
    const site = { id: '1', name: 'Test Site' };
    render(<SiteCard site={site} />);
    expect(screen.getByText('Test Site')).toBeInTheDocument();
  });

  it('should call onEdit when edit button clicked', () => {
    const site = { id: '1', name: 'Test Site' };
    const onEdit = jest.fn();
    render(<SiteCard site={site} onEdit={onEdit} />);
    
    screen.getByRole('button', { name: /edit/i }).click();
    expect(onEdit).toHaveBeenCalledWith(site);
  });
});
```

---

## 🔄 测试覆盖

### 覆盖范围

| 模块 | 覆盖率 | 测试文件 |
|------|--------|--------|
| **shared/** | 高 | schemas.test.ts, groupStyle.test.tsx |
| **main/** | 中 | webdav-manager.test.ts, update-service.test.ts |
| **renderer/** | 中 | useSiteGroups.test.ts, useAutoRefresh.property.test.ts |

### 运行测试

```bash
# 单次运行所有测试
npm run test

# 监听模式（开发时使用）
npm run test:watch

# 生成覆盖率报告
npm run test:coverage

# 运行特定测试文件
npm run test -- schemas.test.ts

# 运行匹配模式的测试
npm run test -- --grep "SiteSchema"
```

---

## 🎯 测试最佳实践

### 1. 清晰的测试名称

```typescript
// ✅ 好：清晰的测试描述
it('should validate valid site and not throw error', () => {
  // 测试代码
});

// ❌ 不好：模糊的测试描述
it('should work', () => {
  // 测试代码
});
```

### 2. 使用 AAA 模式

```typescript
// ✅ 好：Arrange-Act-Assert 模式
it('should add site to group', () => {
  // Arrange: 准备测试数据
  const group = { id: '1', name: 'Group 1', sites: [] };
  const site = { id: '1', name: 'Site 1' };
  
  // Act: 执行操作
  group.sites.push(site);
  
  // Assert: 验证结果
  expect(group.sites).toHaveLength(1);
  expect(group.sites[0]).toEqual(site);
});
```

### 3. 避免测试之间的依赖

```typescript
// ✅ 好：每个测试独立
describe('SiteGroup', () => {
  let group: SiteGroup;
  
  beforeEach(() => {
    group = { id: '1', name: 'Group 1', sites: [] };
  });
  
  it('should add site', () => {
    group.sites.push({ id: '1', name: 'Site 1' });
    expect(group.sites).toHaveLength(1);
  });
  
  it('should remove site', () => {
    group.sites = [];
    expect(group.sites).toHaveLength(0);
  });
});
```

### 4. Mock 外部依赖

```typescript
// ✅ 好：Mock IPC 调用
jest.mock('electron', () => ({
  ipcRenderer: {
    invoke: jest.fn().mockResolvedValue({ success: true })
  }
}));

it('should call IPC', async () => {
  const result = await window.ipcRenderer.invoke('api:request');
  expect(result.success).toBe(true);
});
```

---

## 📈 测试覆盖率目标

| 类型 | 目标 |
|------|------|
| 语句覆盖率 | > 80% |
| 分支覆盖率 | > 75% |
| 函数覆盖率 | > 80% |
| 行覆盖率 | > 80% |

---

## 🔄 自指

当此文件夹中的文件变化时，更新本索引和 PROJECT_INDEX.md

---

**版本**: 3.1.3
**更新日期**: 2026-10-22 - 补齐 DSH / 路由拆分 / 页面工具测试索引

## 架构与数据管理重构（2026-10-24）

- [storage-ipc-handler.test.ts](storage-ipc-handler.test.ts): 代理启停提交顺序、持久化失败与版本冲突回归
- [architecture-boundaries.test.ts](architecture-boundaries.test.ts): 进程依赖、类型和旧持久化入口架构门禁
- [peer-adoption.test.ts](peer-adoption.test.ts): 相关行为回归测试
- [sites-page-redesign.test.tsx](sites-page-redesign.test.tsx): 相关行为回归测试
- [config-file-profile-service.test.ts](config-file-profile-service.test.ts): 相关行为回归测试
- [route-analytics-service.test.ts](route-analytics-service.test.ts): 相关行为回归测试
- [route-stats-service.test.ts](route-stats-service.test.ts): 相关行为回归测试

## 职责子模块（2026-10-24）

- [storage/](storage/FOLDER_INDEX.md)
- [request-manager.test.ts](request-manager.test.ts) 去重、失效、失败重试及容量边界。
- [page-lifecycle.test.ts](page-lifecycle.test.ts) 页面失败关闭与幂等引用释放。
- [request-body.test.ts](request-body.test.ts) 真实 HTTP chunked 容量边界与配置归一化。

- [useApplicationData.test.tsx](useApplicationData.test.tsx) 前后台配置刷新加载状态交错回归。

- [chrome-lifecycle.test.ts](chrome-lifecycle.test.ts) 槽位导航与启动失败、并发引用和幂等释放。
