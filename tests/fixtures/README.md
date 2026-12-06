# Fixtures

The worker captures listed in `capture-manifest.json` are real, unedited captures, with one exception:
`pi-output-explore-code.jsonl` had its home directory prefix replaced with `/home/user` on 2026-12-06,
because it carried a secrets file path.

The following 7 captures still carry a real home directory path and stay unedited:

- `claude-p-output-stream-json.jsonl`
- `pi-output-code-review.jsonl`
- `pi-output-compaction.jsonl`
- `pi-output-errored-404-account-zdr.jsonl`
- `pi-output-errored-single-message.jsonl`
- `pi-output-truncation-length.jsonl`
- `pi-output-vllm-qwen25.jsonl`
