#!/bin/zsh
set -eu
node_dir=${0:A:h}
input_path=${1:-"$node_dir/input.example.json"}
if [[ ! -f "$input_path" ]]; then
  printf '找不到输入文件：%s\n' "$input_path" >&2
  exit 1
fi
if [[ -z "${SCRIPT_API_KEY:-}" ]]; then
  read -rs 'SCRIPT_API_KEY?请输入网关 API Key（输入隐藏）：'
  printf '\n'
fi
export SCRIPT_API_KEY
export SCRIPT_API_URL=${SCRIPT_API_URL:-'https://newapi.yuaiweiwu.com/v1/chat/completions'}
if [[ -z "${SCRIPT_MODEL:-}" ]]; then
  printf '正在查询可用模型……\n'
  node --input-type=module <<'JS'
try {
  const r = await fetch('https://newapi.yuaiweiwu.com/v1/models', {
    headers: { authorization: `Bearer ${process.env.SCRIPT_API_KEY}` },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw Error(`HTTP ${r.status}`);
  const data = await r.json();
  if (Array.isArray(data.data)) for (const m of data.data) if (typeof m.id === 'string') console.log(m.id);
} catch (e) {
  console.error(`无法读取模型列表：${e.message}`);
}
JS
  read -r 'SCRIPT_MODEL?请输入网关已开通的文本模型 ID：'
fi
export SCRIPT_MODEL
printf '将调用一次全剧拆场，每场调用一次扩写。校验失败时该阶段再试一次。\n'
node "$node_dir/cli.mjs" "$input_path" "${2:-$node_dir/run-$(date +%Y%m%d-%H%M%S)-$$}"
