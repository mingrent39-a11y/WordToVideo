#!/bin/zsh
set -eu
script_dir=${0:A:h}
cd "$script_dir/.."
action_input=${1:-action_sequence_node_v2/input.example.json}
if [[ ! -f "$action_input" ]]; then
  printf '找不到输入文件：%s\n' "$action_input" >&2
  exit 1
fi
action_output="action_sequence_node_v2/result-$(date +%Y%m%d-%H%M%S)-$$.json"
printf '请输入网关 API Key（输入不显示）：'
read -rs action_key
printf '\n'
if [[ -z "$action_key" ]]; then
  printf '密钥不能为空。\n' >&2
  exit 1
fi
export ACTION_API_KEY="$action_key"
export ACTION_API_URL='https://newapi.yuaiweiwu.com/v1/chat/completions'
printf '正在查询可用模型……\n'
node --input-type=module <<'JS'
try {
  const r = await fetch('https://newapi.yuaiweiwu.com/v1/models', {
    headers: { authorization: `Bearer ${process.env.ACTION_API_KEY}` },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw Error(`HTTP ${r.status}`);
  const data = await r.json();
  if (!Array.isArray(data.data)) throw Error('模型列表格式不符合预期');
  for (const m of data.data) if (typeof m.id === 'string') console.log(m.id);
} catch (e) {
  console.error(`无法读取模型列表：${e.message}`);
  process.exitCode = 1;
}
JS
printf '\n请输入要使用的文本模型 ID：'
read -r ACTION_MODEL
if [[ -z "$ACTION_MODEL" ]]; then
  printf '模型 ID 不能为空。\n' >&2
  exit 1
fi
export ACTION_MODEL
printf '将输入文件 %s 发送至该网关，最多调用三次，可能产生费用。\n' "$action_input"
printf '结果输出到 %s（文件已存在时不会覆盖）。\n' "$action_output"
node action_sequence_node_v2/cli.mjs "$action_input" "$action_output"
