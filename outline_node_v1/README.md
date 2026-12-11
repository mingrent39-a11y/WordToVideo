# 剧本大纲交互 Node v1（`outline_node_v1`）

面向**英语教学短片改编**的多轮交互式 Agent Node：接收一段约 60 词、3~4 个角色的英语课文，通过 **方案 B（双步分离架构）** 在多轮对话中实时维护结构化剧本大纲草稿，并生成情境化快捷选项按钮，引导用户高效确定画面风格、镜头感、大致时长范围（1~2 分钟弹性区间）、人物形象与剧情台词，最终输出可直接喂给 `script_node_v1` 的标准剧本大纲。

## 核心架构（方案 B：双步分离 + 确定性护栏）

每一轮交互内部按三段式运行：

1. **Step 1：大纲状态更新器（`prompts/state_updater.txt`）**
   - 首轮接收英语课文即主动生成完整可读的 v1 初稿（100% 拆出原课文台词 + 暂拟角色视觉锚点、主场景和 4~5 拍起承转合剧情）。
   - 后续轮次增量更新草稿，尊重已确认项，并在画风或时长区间变动时自动做全局一致性联动。
2. **中间确定性代码护栏层（`node.mjs`）**
   - **原文 100% 保留校验**：逐字核对 `original_lines` 来自原始英文课文，且每一句都完整出现在 `story_beats` 中；漏句或篡改会自动触发 Step 1 带精准反馈重试一次。
   - **时长弹性区间兜底**：严禁锁死精确秒数（强制 `max_sec - min_sec >= 15`），若用户输入精确秒数会自动规整为弹性区间并注入温和提醒给 Step 2。
   - **定稿门禁校验**：导演三项（画面风格、镜头感、大致时长范围）未全部确认或首轮未经核对时，阻止提前定稿。
3. **Step 2：编剧导演引导器（`prompts/director_guide.txt`）**
   - 用简洁中文播报变更与重点，每轮支持合并 1~2 组强相关快捷选项按钮（例如首轮合并「画面风格 + 大致时长范围」，次轮合并「镜头感 + 初稿人物/剧情审阅」），通常 2~3 轮即可定稿。

## 在 Mac 上运行

需要 Node.js 22 或更高版本，零第三方依赖。

### 1. 双栏可视化交互工作台（推荐，左侧快捷引导 + 右侧实时大纲草稿）

```sh
cd outline_node_v1
zsh connect.sh
```

按提示输入网关 API Key 和模型 ID 后，浏览器打开终端打印的地址（默认 `http://127.0.0.1:3789`）即可体验实时大纲草稿 + 快捷选项按钮，定稿后自动生成 `outline.json` 和 `script_input.json`。

### 2. 终端多轮交互 CLI

```sh
zsh connect.sh --cli
```

或传入自定义英文课文 JSON：

```sh
zsh connect.sh --cli /绝对路径/my_textbook.json
```

### 3. 单轮 JSON 管道模式（供外部编排器调用）

```sh
OUTLINE_API_KEY=... OUTLINE_MODEL=... node cli.mjs --turn request.json response.json
```

### 4. 对接下游 `script_node_v1`

定稿后生成的 `script_input.json` 与 `script_node_v1/input.example.json` 完全同形（`{ "script_outline": "..." }`），且逐字保留全部英文原句与新增衔接句，可直接运行：

```sh
zsh ../script_node_v1/connect.sh /绝对路径/script_input.json
```

## 环境变量说明

| 环境变量 | 说明 |
| --- | --- |
| `OUTLINE_API_KEY` | 网关 API Key（未设置时自动兼容读取 `SCRIPT_API_KEY`） |
| `OUTLINE_MODEL` | 默认文本模型 ID（未设置时自动兼容读取 `SCRIPT_MODEL`） |
| `OUTLINE_UPDATER_MODEL` | 可选：单独指定 Step 1（状态更新器）使用的模型 |
| `OUTLINE_GUIDE_MODEL` | 可选：单独指定 Step 2（导演引导器）使用的模型 |
| `OUTLINE_API_URL` | 可选：HTTPS Chat Completions 接口地址（默认沿用项目网关） |
| `OUTLINE_PORT` | 可选：Web 工作台端口，默认 `3789` |

## 程序化调用与测试

- `node.mjs` 导出：
  - `createSession({ source_text, session_id })`
  - `runTurn(session, turnInput, models, hooks)`（`models` 可传单模型，也可传 `{ updaterModel, guideModel }` 双模型）
  - `buildScriptNodeInput(outlineOrSession)`（输出下游 `script_node_v1` 标准输入）
  - `buildFinalBundle(session)`
- 运行离线单元测试：

```sh
node --test test.mjs
```
