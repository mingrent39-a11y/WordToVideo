#!/bin/zsh
set -eu
node_dir=${0:A:h}
mode="web"
input_path="$node_dir/input.example.json"

if [[ "${1:-}" == "--cli" ]]; then
  mode="cli"
  shift
  input_path=${1:-"$node_dir/input.example.json"}
elif [[ "${1:-}" == "--web" ]]; then
  mode="web"
  shift
fi

if [[ -z "${OUTLINE_API_KEY:-}" && -z "${SCRIPT_API_KEY:-}" ]]; then
  read -rs 'OUTLINE_API_KEY?请输入网关 API Key（输入隐藏）：'
  printf '\n'
fi

if [[ -z "${OUTLINE_MODEL:-}" && -z "${SCRIPT_MODEL:-}" ]]; then
  read -r 'OUTLINE_MODEL?请输入网关已开通的文本模型 ID：'
fi

export OUTLINE_API_KEY OUTLINE_MODEL SCRIPT_API_KEY SCRIPT_MODEL

if [[ "$mode" == "cli" ]]; then
  run_dir=${2:-"$node_dir/run-$(date +%Y%m%d-%H%M%S)-$$"}
  printf '将以终端多轮模式运行（每轮调用 Step 1 状态更新 + Step 2 导演引导）。\n'
  node "$node_dir/cli.mjs" "$input_path" "$run_dir"
else
  export OUTLINE_RUN_DIR=${OUTLINE_RUN_DIR:-"$node_dir/web-run-$(date +%Y%m%d-%H%M%S)-$$"}
  printf '正在启动双栏可视化交互工作台（左侧快捷引导 + 右侧实时大纲草稿）...\n'
  node "$node_dir/server.mjs"
fi
