# Berry Design — Berry-HAPI 视觉与交互设计语言规范

代码真相源：
- 令牌与徽章：`android/app/src/main/kotlin/app/hapi/companion/ui/theme/BerrySurfaceSpec.kt`（别名 `BerryDesign`）
- 通用分组行与控件：`android/app/src/main/kotlin/app/hapi/companion/ui/theme/BerryDesignComponents.kt`（`BerryIconChip`、`BerryInsetDivider`、`BerryGroupedRow`、`BerryActionButton`）

## 1. 圆角体系
| 层级 | 圆角 | 适用组件 |
|---|---|---|
| 居中弹窗 / 抽屉边缘 | `28.dp` (`DialogCorner`) | `HapiAlertDialog`、`HapiChoiceDialog`、`SessionConfigSheet`、`ThreadSidePanel` |
| 浮层菜单 / 分组卡片 / Hero 徽标 | `24.dp` (`CardCorner`) | `HapiMenuSurface`、`SettingsCard`、关于页徽标与卡片、账本分组卡片 |
| 轻量悬浮条 / 提示卡 | `20.dp` (`FloatingCorner`) | `HapiToastCard`、`FueCalloutCard`、`SuggestionPopup`、`AsyncQuestionsPanel` |
| 弹窗内嵌手风琴分组卡 | `18.dp` | `ModelPickerList` 模型分组卡片、`SessionCatalogDialog` 网关分组卡片 |
| 交互行 / 按钮 / 输入框 / 选择格 / 报错块 | `14.dp` (`ControlCorner`) | `HapiButton`、`BerryActionButton`、`SettingsChoiceCell`、`OptionRow`、`HapiTextField` |
| 图标柔和底托 | `10.dp` (`IconChipCorner`, `32.dp` 见方) | `BerryIconChip`（设置主页、关于页、设置子页、长按菜单、附件弹窗） |
| 悬浮返回键 / 头像 / 提醒圆点 | `CircleShape` | 悬浮 `<` 返回键（`44.dp`）、居中大头像（`76.dp`）、`BerryCountBadge`（单位数严格 `20×20.dp` 正圆） |

## 2. 核心页面范式（关于页标杆结构）
1. **真沉浸式系统栏**：`HapiAppRoot` 仅保留横屏左右挖孔保护；每个页面在**自身背景色内部**以 `statusBars.union(displayCutout).only(Top)` 避让顶部，画布（`#F6F7F8` 柔灰或终端 `#161B22` 深黑）直铺到 `y = 0`，绝不出现白色状态栏断层。
2. **悬浮圆形返回键**：左上角 `44.dp` `CircleShape` 纯白浮钮 + 柔和弥散阴影 + `0.5.dp` 微弱轮廓，无顶栏硬分割线。
3. **居中 Hero 区**：`76.dp` 圆形头像或 `24.dp` 深色微渐变圆角方徽标 + `20~22.sp Bold` 主标题同行配圆角版本小胶囊 + `14.sp` 浅灰副标题。
4. **`24.dp` 纯白分组卡片 + `BerryGroupedRow`**：
   - 分组上方克制 `13.sp Medium` 浅灰标签（缩进 `10.dp`）；
   - 每行 `56.dp` 舒朗行高、`horizontal = 18.dp`、`32.dp` `BerryIconChip` + `14.dp` 间距 + `15.5.sp Medium` 标题 + 右侧浅灰值 + `16.dp` `>` 箭头；
   - 行间使用 `BerryInsetDivider(hasLeadingIcon = true)`（`start = 64.dp, end = 18.dp`，精准对齐文字起点，末行无分割线）。
5. **交互按压铁律**：所有可点击行与按钮必须在 `.clickable`/`.selectable` **之前** `.clip(BerryDesign.ControlShape)`，严禁长方形直角按压水波纹。

## 3. 右侧对齐硬性不变量（严禁箭头错位）
- **绝对禁止**在 `Row` 中同时对左侧 `label` 设 `weight(1f)` 又对右侧 `value` 设 `weight(0.85f, fill = false)`——那会把短值与 `>` 箭头推到卡片中间，导致上下行 `>` 箭头错位、长版本号被提前截断！
- **标准写法（已封装于 `BerryGroupedRow`）**：有 `value` 时由 `value` 独占唯一的 `Modifier.weight(1f)` 并设 `textAlign = TextAlign.End`；无 `value` 时由 `label` 独占 `Modifier.weight(1f)`；`trailing` 与 `Chevron (16.dp)` 紧跟其后，保证所有行的右值和 `>` 箭头**亚像素级严格齐平于 `cardRight - 18.dp`**。

## 4. 色彩、模糊与动效规范
- **图标底托**：统一用 `BerryDesign.iconChipFill(tokens, destructive)`，严禁对 `tokens.subtleBg` 改 alpha。
- **全屏通透弹窗模糊**：清除 `FLAG_DIM_BEHIND`（`dimAmount = 0f`），开启 `decorFitsSystemWindows = false` + `isNavigationBarContrastEnforced = false` + API 31+ `18.dp` `FLAG_BLUR_BEHIND`。
- **提醒角标**：统一用 `BerryCountBadge`（`1..9` 严格 `20×20.dp` 正圆，现代珊瑚红 + `includeFontPadding = false`）。
- **动效**：顶部悬浮提示/菜单/弹窗采用 iOS 弹簧滑入滑出；发送消息气泡采用提升至 `LazyColumn` 之上的 `localId` 共享 `Animatable` 右下角无缝飞出（乐观行→回显行零闪烁接力）；系统开启 `reducedMotion` 时自动退化无动画。
