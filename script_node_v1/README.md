# 剧本 Node v1

输入一份剧本大纲。节点先规划全剧场次，再按顺序写出每场正文，汇总该场实际出现或发声的人物、地点和关键道具。每场的独立 JSON 可以直接交给 Action Sequence Node v2。

## 在 Mac 上运行

需要 Node.js 22 或更高版本。进入解压后的 script_node_v1 文件夹，执行：

~~~sh
zsh connect.sh
~~~

按提示输入网关 Key 和已开通的文本模型 ID。默认把 input.example.json 送往项目当前使用的网关。每次正常运行调用一次拆场，再为每场调用一次扩写。某次响应的 JSON 或字段校验失败时，只重试该次调用一次。网关请求失败时停止并显示失败阶段及原因。

用自己的剧本时，准备 UTF-8 JSON，例如：

~~~json
{"script_outline":"输入完整剧本大纲，保留原文台词和事件顺序。"}
~~~

运行 `zsh connect.sh /绝对路径/我的大纲.json`。也可以通过 `SCRIPT_API_KEY`、`SCRIPT_MODEL` 和可选的 `SCRIPT_API_URL`（完整的 HTTPS Chat Completions 地址）配置网关，执行 `node cli.mjs 输入.json 新的运行目录`。指定的运行目录由程序新建。

## 读取结果

| 运行目录内的文件 | 内容 |
| --- | --- |
| scene_plan.json | 全剧拆场规划，可查看场首状态、事件、指定台词与场尾状态。 |
| scenes/001.json 等 | 每场校验通过即保存一份，可定位失败前已经完成的内容。 |
| script.json | 最终整剧，包含原始 script_outline 和按叙事顺序排列的 scenes。全剧和交接文件完成后生成。 |
| action_inputs/001.json 等 | 每次把其中一份作为 Action Sequence Node v2 的输入。地点名称和初始空间关系合并进 scene.spatial_context。 |

## 提示词与程序调用

- prompts/plan_scenes.txt 控制全剧拆场。
- prompts/expand_scene.txt 控制逐场扩写。该次调用同时读取原始大纲、当前规划、相邻规划和已完成的上一场正文。
- node.mjs 导出 createScript(input, model) 和 buildActionInputs(script)。前者返回整剧，后者返回下游逐场输入数组。也可单独调用 planScenes(input, model) 和 expandScene(context, model)。context 包含 script_outline、current_plan，可另传 previous_plan、previous_scene、next_plan。
- model.complete 接收 system、input、previous 和 feedback，返回 JSON 对象或 JSON 字符串。后两项在上次输出需要修正时提供。
- input.example.json 和 output.example.json 是配套的人工示例。运行 `node --test test.mjs` 可离线验证两阶段调用与校验行为。

程序核对字段、场次和地点 ID、规划与正文的人物资料及指定台词文本顺序。画外人物有没有被误写成入镜、对白是否归属正确、剧情是否自然、跨场状态是否接续，还需结合生成正文判断。
