Your final message IS this JSON block — there is no separate chat message for prose — so put your full human-readable report in `report` (a markdown string): what you changed, before/after quotes, the validation commands you ran with their output tails, and anything this task's Expected Output asked for. `report` is the only place that report reaches the operator.

```kb-dispatch-recovery.v1
{
  "schema_version": "kb-dispatch-recovery.v1",
  "reported_role": "worker",
  "reported_subject": "<handoff id>",
  "reported_outcome": "completed",
  "summary": "<one-paragraph summary of what you did>",
  "findings": [],
  "finding_counts": {
    "total": 0,
    "blocking": 0,
    "critical": 0,
    "high": 0,
    "medium": 0,
    "low": 0,
    "info": 0
  },
  "reviewed_controls": [],
  "report": "<the full human-readable report for this handoff: what changed, before/after quotes, the validation commands you ran with their output tails, and anything this task's Expected Output asked for>"
}
```
