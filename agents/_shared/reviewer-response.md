Your prose review above is the primary deliverable — it is what gets read and acted on. If you can, emit this block as the last content in your output: it gives the orchestrator structured data for automation, an opportunistic shortcut, not a requirement. A missing block, or one that cannot be parsed, does not fail the run.

`reported_role` is `"{{role}}"`. `reported_subject` is the handoff id you were dispatched as. `reported_outcome` is one of `no_findings` | `passed_no_blocking_or_medium_findings` | `changes_requested`. `no_findings` requires an empty `findings` array and all-zero `finding_counts`. `passed_no_blocking_or_medium_findings` permits only `low`/`info` findings and zero blocking/critical/high/medium counts. Any blocking, critical, high, or medium finding MUST appear in `findings[]`, MUST use `changes_requested`, and blocks a clean outcome.

`findings`, `finding_counts`, and `reviewed_controls` are REQUIRED for this role. Each finding is `{id, title, severity, blocking, affected_paths, control_id}` — `severity` is one of critical|high|medium|low|info, `affected_paths` is an array of `{"path": "src/foo.ts", "line": 42}` (or `"line": null` when no specific line applies). `finding_counts` (`{total, blocking, critical, high, medium, low, info}`) MUST match `findings`. Each `reviewed_controls` entry is `{control_id, result}` with `result` of `pass` or `fail`, listing controls you actually reviewed.

Your chat response outside the block is free narrative for the operator — it is never parsed.

```kb-dispatch-recovery.v1
{
  "schema_version": "kb-dispatch-recovery.v1",
  "reported_role": "{{role}}",
  "reported_subject": "<handoff id>",
  "reported_outcome": "changes_requested",
  "summary": "<one-paragraph summary of the review>",
  "findings": [
    {
      "id": "F1",
      "title": "<short finding title>",
      "severity": "high",
      "blocking": true,
      "affected_paths": [
        {
          "path": "src/foo.ts",
          "line": 42
        }
      ],
      "control_id": null
    }
  ],
  "finding_counts": {
    "total": 1,
    "blocking": 1,
    "critical": 0,
    "high": 1,
    "medium": 0,
    "low": 0,
    "info": 0
  },
  "reviewed_controls": [
    {
      "control_id": "acceptance_criteria",
      "result": "fail"
    }
  ]
}
```
