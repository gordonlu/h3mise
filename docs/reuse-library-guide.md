# 素材与制作经验复用库使用指南

跨项目复用角色、场景、服装造型、媒体、Prompt 与 MV/短剧制作方案。库是 **H3MISE Home 级的全局库**（默认 `~/.h3mise`，可用 `H3MISE_HOME` 覆盖），对同一 Home 下的所有项目可见。

- Web 入口：左侧边栏 **工作台 → 素材复用库**（路由 `/library`）。
- Agent 入口：MCP 工具 `search_library` / `list_library` / `get_library_item` / `publish_to_library` / `import_library_item` / `update_library_item` / `delete_library_item`（见 [agent-mcp.md](agent-mcp.md)）。

## 1. 数据安全与项目独立性

复用采用“**显式发布 + 文件复制 + 项目内独立副本**”，不是跨项目实时引用：

1. **发布**时，库会把媒体/图片文件复制到 `<H3MISE_HOME>/library/files/`，并把实体、Prompt、方案等结构数据写入全局 `registry.db` 的 `library_entries`。源项目之后被删除，库条目和缩略图仍保留。
2. **导入**时，库再次把文件复制进目标项目自己的 `assets/`，并在目标项目数据库中创建**全新 ID** 的媒体、实体、角色状态、Prompt 版本、Beat/Shot 与计划。
3. 导入后在目标项目里改名、删除绑定或删除项目，**不会**影响库条目、来源项目或其它已导入项目；反之删除库条目，也**不会**删除任何项目里已经导入的副本（仅删除库自身的复制文件）。
4. 发布是显式动作：不会自动扫描或上传项目内容；库完全本地，不调用付费 API。

## 2. Web UI 操作

### 2.1 发布当前项目的内容

页面左侧“**发布当前项目内容**”：

1. 在“类型”中选择：媒体 / 角色 / 场景 / 服装造型 / 道具 / Prompt / 制作方案。
2. “来源”下拉会在进入页面和切换类型时**自动加载当前项目**的可发布对象：
   - 媒体：已导入的图片/视频/音频；
   - 实体：按所选类型过滤的角色/场景/道具；
   - 服装造型：角色状态（含服装、发型与造型图）；
   - Prompt：先选镜头，再选该镜头的不可变 Prompt 版本；
   - 制作方案：发布当前项目最新版本的计划（自动包含 Beats、镜头设置与各镜头 Prompt 草稿；旧项目即使没有保存过“制作计划”，也会从既有节拍/镜头/Prompt 合成）。
3. 可覆盖名称、填写逗号分隔标签，点击“**发布到复用库**”。相同来源重复发布会自动去重并返回既有条目。

### 2.2 检索与浏览

- 顶部搜索框支持名称、描述、标签与结构化内容的多关键词（空格分隔，AND）；回车或点“搜索”。
- 类型 chips 快速过滤；左侧“库统计”显示各类型数量与累计复用次数。
- 卡片展示缩略图、类型徽标、标签、来源项目与复用次数；点击卡片打开右侧详情抽屉。

### 2.3 详情、收藏、标签与删除

详情抽屉可预览大图/媒体信息，编辑名称与标签（“保存信息”）、收藏/取消收藏，或“删除”库条目（有确认；项目内副本保留）。“结构化内容”可展开查看完整 payload。

### 2.4 导入到当前项目

在详情抽屉底部“**导入到当前项目**”：

- **媒体**：可选择目标镜头并选择绑定角色（`first_frame` 首帧、`identity` 身份、`environment` 环境、`costume` 服装），导入的同时建立参考绑定。
- **角色 / 场景 / 服装 / 道具**：复制图片并重建实体与角色造型状态。
- **Prompt**：必须选择一个目标镜头；导入会在该镜头下新增一个**不可变 PromptVersion**，不会覆盖历史版本。
- **制作方案**：无需镜头参数；会在当前项目实例化一套新的 Beat/Shot（默认 **append 追加**，不覆盖现有内容；Agent 可传 `mode:"replace"`），回填时长/模式、导入 Prompt 草稿，并保存一份可继续审阅的制作计划。

导入成功后顶部出现结果横幅，列出新建的实体/媒体/Prompt/镜头/绑定数量；左侧导航的镜头计数与 Production 概览会响应式刷新。

## 3. Agent / MCP 典型流程

```text
# 项目 A：沉淀
publish_to_library { kind:"character", sourceId:"ent-001", tags:["主角"] }
publish_to_library { kind:"costume",   sourceId:"cstate-001" }
publish_to_library { kind:"plan",      sourceId:"latest", tags:["mv-template"] }

# 新项目 B/C：检索并复用
search_library { query:"主角 角色", kind:"character" }
import_library_item { itemId:"lib-003" }                       # 角色+图片
import_library_item { itemId:"lib-005", shotId:"shot-002",
                      bindShotId:"shot-002", roles:["first_frame"] }
import_library_item { itemId:"lib-009", mode:"append" }        # 整套方案
```

Agent 同样遵循项目隔离：所有 `import_*` 都作用于**当前打开的项目**；切换项目用 `open_project`。跨项目检索不需要切换到来源项目，因为库是全局的。

## 4. 旧项目与移动/备份兼容性

- 新版本对 registry 与项目数据库只做**增量迁移**（registry v4 新增 `library_entries`；项目库沿用既有迁移），旧项目的镜头、Take、时间线与导出不会被改写。
- 当你把整个 `<H3MISE_HOME>` **复制/恢复/移动到新路径或新机器**后启动，服务会在 `scanProjectsDir` 阶段按项目目录名末尾的稳定 ID 后缀（`<slug>-<8位id>.h3studio`）自动把 registry 中失效的绝对 `dir_path` **重定位到新位置**，不会再为同一项目生成重复条目；重命名过的目录则按唯一目录名兜底匹配。
- 旧项目若没有“制作计划”版本，仍可把既有 Beats/Shots/Prompts 合成为方案模板发布到库。

## 5. 常见问题

- **删除库条目会影响已导入项目吗？** 不会。导入是独立副本；删除只影响全局库列表与其复制文件。
- **删除来源项目会让库条目失效吗？** 不会。发布时文件已复制进 `<home>/library/files`，结构化 payload 已存入库数据库；来源仅保留文字溯源。
- **库是云端共享吗？** 不是。它是本机 Home 级库；多机器共享可复制整个 `<H3MISE_HOME>/library` 与 `registry.db`（建议先停服）。
- **方案导入会自动绑定素材吗？** 当前版本重建 Beat/Shot/Prompt 文本与设置；模板内媒体到镜头的自动绑定尚未级联，媒体/角色/服装请通过对应库条目导入并用 `bindShotId/roles` 或 UI 绑定。
- **检索为什么不是语义搜索？** 当前为本地多关键词全文过滤，适合单机数百至数千条目；语义检索与合集打包属于后续增强。

## 6. 自动化验证

- 多项目 API E2E（A 发布 / B、C 导入 / 隔离 / 重启持久化）：`node scripts/reliability/library-e2e.mjs`（`pnpm test:e2e:library`）。
- 真实浏览器 E2E（检索、发布面板、详情抽屉、UI 导入、截图）：`node scripts/reliability/browser-library-e2e.mjs`（`pnpm test:e2e:library-ui`）。
- 旧 Home 兼容性可用历史 E2E 产物目录复制到临时 `H3MISE_HOME` 后启动验证；迁移与重定位有 `server/test/project-store.test.ts` 覆盖。
