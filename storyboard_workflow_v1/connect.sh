#!/bin/zsh
set -eu
node_dir=${0:A:h}
mode="web"
input_path="$node_dir/../outline_node_v1/input.example.json"

if [[ "${1:-}" == "--cli" ]]; then
  mode="cli"
  shift
  input_path=${1:-"$node_dir/../outline_node_v1/input.example.json"}
elif [[ "${1:-}" == "--from-outline" ]]; then
  mode="from-outline"
  shift
  input_path=${1:?请提供大纲 JSON 路径}
elif [[ "${1:-}" == "--web" ]]; then
  mode="web"
  shift
fi

if [[ ! -f "$node_dir/../.env" ]]; then
  if [[ -z "${WORKFLOW_API_KEY:-}" && -z "${OUTLINE_API_KEY:-}" && -z "${SCRIPT_API_KEY:-}" ]]; then
    read -rs 'WORKFLOW_API_KEY?请输入文本模型网关 API Key（输入隐藏）：'
    printf '\n'
  fi

  if [[ -z "${WORKFLOW_MODEL:-}" && -z "${OUTLINE_MODEL:-}" && -z "${SCRIPT_MODEL:-}" ]]; then
    read -r 'WORKFLOW_MODEL?请输入文本模型 ID（将用于大纲、剧本、动作与分镜全链路）：'
  fi

  export WORKFLOW_API_KEY WORKFLOW_MODEL OUTLINE_API_KEY OUTLINE_MODEL SCRIPT_API_KEY SCRIPT_MODEL
fi

if [[ "$mode" == "cli" ]]; then
  run_dir=${2:-"$node_dir/run-$(date +%Y%m%d-%H%M%S)-$$"}
  printf '将以终端全链路模式运行：多轮定大纲 → 自动生成完整分镜表。\n'
  node "$node_dir/cli.mjs" "$input_path" "$run_dir"
elif [[ "$mode" == "from-outline" ]]; then
  run_dir=${2:-"$node_dir/run-$(date +%Y%m%d-%H%M%S)-$$"}
  printf '直接从大纲文件执行下游全链路（剧本 → 动作序列 → 分镜表）...\n'
  node "$node_dir/cli.mjs" --from-outline "$input_path" "$run_dir"
else
  printf '正在启动全链路一体工作台（多轮对话定大纲 → 一键生成完整分镜表）...\n'
  node "$node_dir/server.mjs"
fi
