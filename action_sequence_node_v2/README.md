# Action Sequence Node v2

把完整剧本大纲和一场戏拆解成动作单元，交给后续分镜节点。每次处理一场戏；不生成分镜、首尾帧或视频。

## 文件有什么用

- `input.example.json`：输入示例。将它复制并修改为真实剧本。
- `output.example.json`：人工编写的输出示例，不是真实模型的生成结果。
- `prompt.txt`：告诉文本模型如何拆动作、记录道具、人物和初步时间。
- `skills/build-action-units/SKILL.md`：动作与关键道具的逐步书写流程。节点自动加载正文并随提示词发送给文本模型；props 无相关关键道具时为空字符串。
- `node.mjs`：节点主体，检查输入、调用模型、检查输出；无效时最多再尝试一次。
- `cli.mjs`：从 JSON 文件读取输入，通过兼容 Chat Completions 的接口调用文本模型并保存结果。
- `connect.sh`：交互式运行示例，输入 API Key 和模型 ID。
- `test.mjs`：离线模拟测试，不调用模型。
- `package.json`：节点信息和运行环境要求；不需要安装第三方 npm 包。

## 输入与输出

输入顶层为 `script_outline`、`scene`。scene 包含 `id`、`script`、`characters`（每人包含 `id` 和 `appearance`）、`props`（字符串数组）和 `spatial_context`（字符串，未知时为 `""`）。外观未知可用空字符串；没有人物或道具时分别用 `[]`。此阶段不要求输入场戏时长或 pace。

结果包含 `status`、`scene_id`、`issues`、`action_sequence` 和 `attempts`。每个动作包含 `start_seconds`、`end_seconds`、`action`、`speaker`、`line`、`props`、`characters`。动作单元在同一条时间轴上依次排列。`attempts` 记录执行情况。成功状态为 `ready`，`needs_input` 表示模型认为关键信息不足，`invalid_input`、`invalid_output` 和 `failed` 分别表示输入不合格式、模型输出未通过检查、调用失败。

台词按中文每秒 4 个汉字、英文每秒 2 个单词计时，混说时两部分相加。同步台词和动作共用单元时段，取两者所需时间中的较长者。程序检查台词是否有足够时间，模型根据剧本判断哪些动作可以与台词同步，以及动作自身需要多久。下游可用 storyboard_node_v1 导出的 `buildStoryboardInput(原始 action 输入, ready 动作结果)` 补齐大纲、场戏正文和空间上下文。

## 如何运行示例

需要 Node.js 22 或更高版本。打开终端，执行：

```bash
cd action_sequence_node_v2
zsh connect.sh
```

按提示输入网关 API Key 和文本模型 ID。示例剧本会发送到脚本中配置的网关，可能产生费用，最多调用两次；Key 不会写入本节点文件。结果保存为当前目录中的 `result-时间-编号.json`，不会覆盖旧结果。

使用自己的输入时，可先修改 `input.example.json` 的副本，然后设置环境变量 `ACTION_API_URL`（HTTPS 的完整 Chat Completions 地址）、`ACTION_MODEL`、`ACTION_API_KEY`，运行 `node cli.mjs 输入文件.json 输出文件.json`。输出文件必须不存在，防止覆盖。也可以复制示例修改后继续使用 `connect.sh`，它默认读取 `input.example.json`。

运行离线检查：

```bash
node test.mjs
```

## 程序接口

`createActionSequence(input, model, {maxAttempts: 2})`，其中 `model.complete({system, input, feedback})` 返回 JSON 对象或 JSON 字符串。最多尝试次数允许 1–3 次，仅输出格式不合格时重试；接口调用失败和 needs_input 不自动重试。节点自身不会自主调用额外工具。
