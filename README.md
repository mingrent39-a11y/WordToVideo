# WordToVideo

将英语课文转成分镜和逐镜视频。在同一个 Web 工作台里完成大纲对话、剧本拆场、动作拆解、场景布局、图集匹配与美术资产、分镜、机位（含备用机位）、首帧和 Seedance 视频生成。分镜可导出 JSON 和 Markdown。

## 启动

需要 Node.js 22 或更高版本（含 npm）。运行生图、裁切、备用机位和视频交付时，`PATH` 中还需要 `ffmpeg` 和 `ffprobe`。

在 macOS 上双击 `start.command`，然后打开终端打印的工作台地址，默认是 [http://127.0.0.1:3790](http://127.0.0.1:3790)。首次启动会从包内安装项目锁定的 npm 依赖。

也可以在交付目录用终端启动：

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm start
```

## 从课文到视频

1. 将 `.env.example` 复制为 `.env`。填写自己有权限使用的文本、生图和 Seedance 网关、模型 ID 和 API Key，再启动服务。文本和生图也可以在工作台右上角「模型配置」填写。Seedance 配置由服务从 `.env` 读取，保存后重启生效。
2. 新建项目，在「交互」载入内置示例或粘贴英文课文，然后确认大纲。
3. 在流水线设置中开启生图，生成分镜、机位和首帧。可从顶部「美术图集」浏览包内的 19 组场景参考图。
4. 打开「Seedance 视频」，按需调整每镜 Prompt、生成时长和参考帧模式。选择镜头并提交，完成后可在工作台播放视频。

无自带账号和 API Key。生图和视频需要能访问所填网关，提交任务可能计费。Seedance 的网关协议和参数示例见 [节点说明](seedance生成节点/seedance-node-v1/README.md)。

Web 工作台的新项目及其输出默认保存在 `storyboard_workflow_v1/workflow-data/`。如果 3790 已被占用，在 `.env` 中设置 `WORKFLOW_PORT=3791`，再访问终端打印的地址。

## CLI 与离线验证

原有工作流入口和节点 CLI 均随包提供，详见 [工作流说明](storyboard_workflow_v1/README.md)。从根目录安装依赖一次后，CLI 与 Web 共用交付包内的依赖。

```sh
npm test
zsh storyboard_workflow_v1/connect.sh --cli
zsh storyboard_workflow_v1/connect.sh --from-outline /绝对路径/script_input.json
```

`npm test` 使用本地测试数据与模拟模型响应，不提交生成请求。
