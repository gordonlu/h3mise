# 沉浸式无限画布（Immersive Infinite Canvas）

> 状态：v1，已合入 `/studio/immersive`。经典工作台仍为 `/studio`。
>
> 相关文档：[01-ui-design.md](01-ui-design.md)、[02-prd-tech.md](02-prd-tech.md)、仓库根目录 [`AGENTS.md`](../../AGENTS.md)。本文与 AGENTS.md 冲突时以 AGENTS.md 为准。

---

## 1. 定位

经典 `/studio` 是"泳道式"工作台：固定列、固定顺序，适合按 Beat 顺序推进，但节点多时需要频繁平移，且资产、Takes、时间线分散在不同列。

沉浸模式提供一张 **Figma / ComfyUI 式的自由画布**：

- 同一份 `GET /api/canvas/graph` 数据，同一套 Pinia store 和 REST API；
- 每个节点都可以自由拖动、框选、多选、连线；
- 画布内可以直接打开经典 Inspector（`StudioInspector`），完成参考、Prompt、预检、生成、Takes、镜头合成与外部 AI 的全部制作动作；
- 画布本身只是投影，不新增数据表，不复制业务逻辑。

## 2. 入口与路由

| 入口 | 位置 |
| --- | --- |
| 经典画布顶栏「沉浸模式」 | `/studio` → `/studio/immersive` |
| 底部工具坞「经典画布 ↗」 | `/studio/immersive` → `/studio` |

路由：`web/src/router.ts` 的 `studio-immersive` → `web/src/pages/ImmersiveStudioPage.vue`。

沉浸页使用 `position: fixed; inset: 0` 覆盖应用外壳，顶栏提供项目 / 剧集切换，因此不依赖左侧导航。

## 3. 布局模型

`web/src/immersive/infinite-layout.ts` 是纯函数模块（无 Vue / DOM 依赖），负责：

- **默认排版**：左列是故事、时间线、导出、角色/状态、素材、参考拆解；中间是按 Beat 分组的列，每列从左到右为 `Beat → Shot → Takes → 选中的 Take`；下方是 Storyboard 行。
- **分组框**：每个 Beat 列生成一个 `group` 矩形，未归属 Beat 的镜头单独成组。
- **用户位置**：用户拖过的节点写入沉浸模式自己的 `localStorage`（`positions.ts`，key 为 `h3mise-immersive-positions:v1:<projectId>:<storyId>`），覆盖默认排版；「重置手动布局」清空它。
- **世界坐标**：所有几何都在世界坐标里计算，视口只做 `translate + scale`。

布局与经典模式**互不影响**：经典模式把泳道位置持久化到服务端 `canvas_node_layouts`，沉浸模式只写本地位置。在任一侧拖动都不会打乱另一侧。

## 4. 交互

| 操作 | 行为 |
| --- | --- |
| 拖动空白 | 平移画布 |
| 滚轮 / `+` `-` / 底部缩放按钮 | 以光标为中心缩放（0.08–1.8） |
| `0` / 底部 ⤢ | 适应画布；镜头多于 90 个时打开首个 Beat 列 |
| Shift + 拖动空白 | 框选（按节点中心判定），Shift 追加选择 |
| 拖动节点 | 移动单个节点；若该节点已在多选中，则整组移动 |
| 双击空白 | 在该位置打开创建菜单（镜头 / Beat / 角色 / 场景 / 道具 / 素材 / 便签） |
| 双击节点 | 打开 Inspector |
| 右键节点 | 打开 RunPlan 菜单（与经典模式同一套 `useRunPlanStore`） |
| 端口拖拽 | 走共享规则表 `canConnect` 与 `useConnect`，不绕过 Preflight / 参考上限 / 能力检查 |
| `j` `k` / 方向键 | 按纵坐标切换镜头 |
| `Enter` | 打开/关闭当前节点的 Inspector |
| `Esc` | 关闭所有浮层并清空选择 |
| `Ctrl/⌘ + K` | 画布内节点搜索（该路由下全局命令面板不抢占此快捷键） |

### 4.1 端口语义与连线引导

端口按类型着色（与经典画布的 Handle 调色板一致），不再是一排同色圆点：

| 类型 | 颜色 | 示例 |
| --- | --- | --- |
| `BEAT` | 紫 `#9c8ee8` | 归属节拍、Beat 输出 |
| `ENTITY` | 蓝 `#6ca8e0` | 角色/场景 |
| `FRAME` | 橙 `#ff8c61` | 首帧、尾帧、尾帧输出 |
| `IMAGE` | 绿 `#47b47b` | 参考图 |
| `VIDEO` | 青 `#4fb8b8` | 视频参考、成片 |
| `AUDIO` | 琥珀 `#e2a23b` | 音频参考 |
| `TAKE` | 淡紫 `#c3b6ff` | 生成结果、入选 |
| `CLIP` | 深绿 `#4f9b78` | 片段 |

- 悬停节点时，每个端口旁显示本地化角色名（如「归属节拍」「首帧」），不用逐个试。
- 端口命中区为 30px（视觉仍是 12px 圆点）。
- 拖动连线时按 `canConnect` 实时计算目标：合法端口放大发光（绿色描边 + 光环），其它端口降到 12% 不透明度；临时连线在命中合法目标时变绿。
- `first_frame` / `last_frame` 同为 `FRAME` 类型，因此颜色相同，用标签和连线时的目标高亮区分。

## 5. 浮层

- `ImmersiveTopBar`：品牌、项目 / 剧集切换、Provider 状态、搜索、Inspector。未选中节点时点 Inspector 会提示先选节点。
- `ImmersiveToolDock`：创建菜单、缩放、搜索 / 大纲 / 小地图 / 重置布局、返回经典画布。
- `ImmersiveCreateMenu`：双击空白处的浮动创建菜单；与工具坞「＋ 添加」共用同一组件，节点创建在双击位置。
- 导入参考素材会上传资产并写入一条 `userPlaced` 布局记录，因此新资产在经典和沉浸两种模式都可见；它只决定新节点的落点，不会移动已有节点。
- `ImmersiveOutlinePanel`：Beat → Shot 大纲 + 资产列表，点击飞行到节点。
- `ImmersiveSearchPalette`：按标题 / id / 副标题搜索节点，支持 ↑↓ / Enter / Esc。
- `ImmersiveMinimap`：Canvas 2D 缩略图 + 当前视口框，可点击/拖动跳转。
- `ImmersiveInspectorDock`：复用 `StudioInspector`，不复制任何制作面板。
- `ContextMenu` / `RunPlanCard` / `PaidActionDialog`：与经典模式共用。

## 6. 多语言

- 沉浸画布的 chrome、创建菜单、大纲、搜索、端口名、镜头状态与 H3 模式均走 `t()`。
- 新增的键统一放在 `studio.immersive.*`，zh / en / ja 三份字典必须同时存在；`web/test/studio-performance.test.ts` 有 key 对齐测试。
- 端口名、状态、模式在 `web/src/immersive/labels.ts` 中解析；共享常量 `SHOT_USER_STATUS_LABEL` / `H3_MODE_LABEL` 仍是中文，经典画布继续使用它们。
- 英文 / 日文下不应出现 `studio.*` 原始 key；节点标题、项目名等用户数据保持原样。

## 7. 性能

### 7.1 沉浸画布

- `visibleNodes()` 只挂载视口 + 320px 预渲染边距内的节点；`visibleEdges()` 只画两端都可见的边。
- 节点尺寸来自 `NODE_SIZE`，不依赖 DOM 测量，因此 500 镜头项目也能在 1 帧内完成窗口计算。
- 缩放到 22% 以下且节点超过 120 个时进入**概览 LOD**：只渲染 Beat 分组框（带镜头数）和提示，不挂载任何节点卡片；500 镜头全览从约 9 秒卡顿降到约 50ms。放大回 22% 以上恢复卡片。
- Beat 分组标签做了反向缩放，任意缩放级别都保持 11px 可读。
- 小地图按 rAF 合并重绘，且跳过 takes / take / character_state 细节。

### 7.2 经典画布（本次同步合入）

- `studioNodeDimensions()` 为每个节点预置 `dimensions`。没有它时 Vue Flow 认为所有节点都"未测量"，`onlyRenderVisibleElements` 会把整张图挂载一遍。
- `StudioCanvas.vue` 的视口窗口化：首屏稳定后只把视口 + 70% overscan 内的节点和边交给 Vue Flow，窗口按 128px 网格量化，平移时不会每帧重建投影。
- `fitView` / 聚焦时临时打开全量节点（`withAllNodes`），依赖预置尺寸完成计算，不需要真正挂载。
- 500 镜头项目首屏打开首个 Beat 列，而不是把整张图（含 500 张 Takes 卡）压到最小缩放。
- 卸载时 `setNodes([]) / setEdges([]) / $destroy()` 释放 Vue Flow 内部状态。

## 8. 安全边界

- 画布事件（连线、拖动、双击）**不会**触发生成或 Storyboard 付费任务。
- 生成仍走 Shot 的主操作 → Preflight → 显式确认；`vref2va` / `faceswap` 仍按工作流能力解析。
- 沉浸模式不新增 Provider 路径，Mock 项目可完全离线使用。

## 9. 文件索引

| 文件 | 作用 |
| --- | --- |
| `web/src/pages/ImmersiveStudioPage.vue` | 页面壳、bootstrap、全局快捷键 |
| `web/src/immersive/infinite-controller.ts` | 视口、布局、选择、创建节点、连线意图、provide/inject |
| `web/src/immersive/infinite-layout.ts` | 纯布局 / 几何 / 窗口计算 |
| `web/src/immersive/positions.ts` | 本地位置持久化 |
| `web/src/immersive/labels.ts` | 状态 / 模式 / 端口名的本地化解析 |
| `web/src/immersive/InfiniteCanvas.vue` | 平移 / 缩放 / 框选 / 连线 / 虚拟化 / 概览 LOD |
| `web/src/immersive/InfiniteNode.vue` | 节点卡片、端口颜色与悬停标签 |
| `web/src/immersive/ImmersiveCreateMenu.vue` | 双击空白 / 工具坞共用的创建菜单 |
| `web/src/immersive/Immersive*.vue` | 顶栏、工具坞、大纲、搜索、小地图、Inspector |
| `web/src/stores/studio.ts` | `studioNodeDimensions` + 预置 `dimensions` |
| `web/src/studio/StudioCanvas.vue` | 经典画布视口窗口化 |

## 10. 已知限制

- 只支持二维平移/缩放，不做 3D 透视或自动布局动画。
- 触屏手势未单独适配（依赖浏览器 Pointer Events）。
- 沉浸位置保存在 `localStorage`，换浏览器或清理站点数据会丢失手动摆放，但不会影响项目数据。
- 概览 LOD 下节点卡片不渲染，只能平移/缩放和看分组；需要编辑时放大到 22% 以上。
- 经典画布仍使用共享的中文状态/模式常量；沉浸画布已本地化，两种模式的标签在英文下不完全一致。
