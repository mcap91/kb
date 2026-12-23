# Building agents

A reference for people and agents who build with models: a single agent, an agentic workflow, an MCP tool
server, or a data pipeline with model steps. It covers how to choose the shape, lay out the files, drive
each step from config, give the model tools, check its output, and keep it inside its limits. It holds
for a coding agent CLI (Claude Code, Codex) today and for an SDK or a managed agent platform later.

## Terms

| Term | Meaning |
|---|---|
| Model | The LLM. It reads text and returns text or a structured request to call a tool. |
| Agent | A model with tools that decides its own next step in a loop: reason, call a tool, read the result, continue or stop. The model orchestrates the work. |
| Agentic workflow | A fixed process that calls a model only at the steps that need reasoning. Code orchestrates the work: sequence, state, retries, checks and delivery. |
| Harness | The program that runs the loop around the model: it sends the prompt, runs the tool calls the model asks for, and returns the results. Claude Code, Codex, an agent SDK and a managed platform are harnesses. |
| Step | One bounded job inside a workflow, with one prompt, its inputs, its outputs and one check. |
| Tool | An executable capability with a name, a description, an input schema and a result. The harness runs it, never the model. |
| MCP server | A program that offers tools, resources and prompts over the Model Context Protocol, so any MCP client can use them. |
| Skill | A folder with a `SKILL.md` procedure, and optional scripts and references, that an agent loads when the task needs it. |
| Subagent | A separate model session with its own context, tools and output contract, started by a parent agent or by code. |
| Hook | Code the harness runs on an event (before a tool call, after a write, at the end of a session) to allow, block or change an action. |
| Check | A pass or fail decision on a step's output, made by code, a model or a person. |
| Guardrail | A limit the runtime enforces and the model cannot argue with: file permissions, a sandbox, a tool allowlist, a budget, an approval gate. A prompt is not a guardrail. |

## 1. Choose the least structure that works

Each rung adds cost and parts to maintain. Climb only when the rung below works and repeats.

1. A chat with a model.
2. A saved prompt or a skill.
3. One agent with its files in folders.
4. An agentic workflow: code runs fixed steps, and a model works inside some of them.
5. Several agents that coordinate.

The icm-architect method states the same ladder: "A workspace for a thing done twice is scaffolding, not
architecture," and "If the whole job fits in one saved prompt, say so and don't build a workspace at all."

Structure has a measured price. In one Anthropic study on a support benchmark, a reviewer on every tool
call raised cost 89% with no accuracy gain. Mandatory subagent delegation added 55%, also with no gain.
Their advice: "Run checks on finished work against clear completion criteria," and "Avoid mandatory
delegation." Add a part when a test shows it helps, and remove a part that shows no effect.

Use an agent for open, exploratory work. Use an agentic workflow for work that must repeat, be audited
or cost a known amount. Most production work is a workflow.

## 2. Split the work: code decides, the model discovers

Give the model only the questions that need judgment. Give everything else to code.

| Question | Who answers | Why |
|---|---|---|
| What is this input? Which parts matter? | Model | Ambiguous, needs reading and reasoning |
| What thresholds, parameters and methods apply? | Code | Fixed per input type, must be repeatable |
| Is the output complete and well formed? | Code (validators) | Mechanical, must not trust the model |
| Retry, stop or ask a person? | Code (orchestrator) | Needs the failure class, not an opinion |

The model returns a structured record of what it found, never pipeline config. Code renders the config
from that record. A model that never writes a threshold cannot invent one.

```text
TRIGGER (CLI, schedule, event, request)
  -> ORCHESTRATOR (code: sequence, state, retries, checkpoints, delivery)
       -> deterministic steps
       -> model steps (bounded, structured output)
       -> checks after every step
  -> RUN RECORD + OUTPUTS + KNOWLEDGE
```

Design the output contract first, because it is the interface between the model and code:

- **Agent discovers, code decides.** The record describes the input. It holds no processing parameters.
- **Flat over nested.** A flat record is easier for the model to fill and for code to check.
- **Few required fields.** Each required field is one more way to fail.
- **Structured warnings.** A warning has a category, a message and the items it affects. Free-text notes get lost.
- **Examples beat descriptions.** Put two or three complete examples of a good record beside the prompt.
  Models follow examples more reliably than abstract schema text.

## 3. Lay out the files

One folder per step. A step reads its own folder and the shared folder, nothing else. Run output goes to a
separate run folder, never into the step folders. This layout follows the Interpretable Context
Methodology (ICM) and its working form, icm-architect.

In kb, a role that runs as its own session or worker lives in `agents/<name>/prompt.md`, and a skill, text
loaded into the caller's own session, lives in `skills/<name>/SKILL.md`.

```text
agents/
  AGENTS.md            entry file: routes to the steps, holds no content
  config.yaml          model, effort, limits, tools and grants per step
  tools.yaml           each tool name and the description the model sees
  _shared/
    templates/         templates every step may read
  <step>/
    prompt.md          the step's instructions
    references/        files only this step reads
    examples/          complete examples of a good output
validators/            one code check per step output
runs/<run_id>/         run output, logs and transcripts
```

Rules for the files:

| Rule | Why |
|---|---|
| One folder holds one step. The folder, the prompt and the step name in config are the same. | A reader finds a step by one name. |
| `prompt.md` states the inputs, the job, the outputs and the check. Exact paths, no "see above". | The model receives the prompt alone, without the folder around it. |
| The prompt names no model and no effort. Those live in config. | A model swap is a config change, not a prompt edit. |
| Keep a step's load small: icm-architect gives about 8,000 tokens as a budget. Prevent, don't compress. | A model reads a short, relevant context better. A monolithic prompt for the same job "typically runs 30k-50k tokens, most of it irrelevant". |
| One home per fact. Other files link to it. | Two copies drift apart. |
| The entry file routes and holds no content. icm-architect keeps it under about 60 lines. | Every session loads it. |
| Status lives on disk: what exists, or one status line in the file it describes. | A cold reader states status without memory. |
| Credentials and transport stay outside the folders. | A prompt or a reference is copied into logs and transcripts. |

**The walk test.** Give an agent with no memory one step folder. It must find the job, the inputs, the
outputs and the check from the files alone. If it fails, move or split files until it passes. Do not add
explanation.

**Where each harness reads these files.**

| Part | Claude Code | Codex CLI | SDK or managed platform |
|---|---|---|---|
| Entry file | `CLAUDE.md` (one line: `@AGENTS.md`) | `AGENTS.md` | You pass it as the system prompt |
| Reusable procedure | Skill: `.claude/skills/<name>/SKILL.md` | Skill: `.agents/skills/<name>/SKILL.md` | Load the skill text yourself, or use the platform's skill support |
| Subagent | `.claude/agents/<name>.md` | A separate `codex exec` call | A separate agent or call, started by your code |
| Tools | MCP servers in `.mcp.json` or `--mcp-config` | MCP servers in its config | MCP client in the SDK, or the platform's tool registry or gateway |
| Limits and permissions | Settings file, permission rules, hooks | Its config file and sandbox mode | Your code, or the platform's policy settings |

Skills follow the open Agent Skills format, which many agent tools read. Check the exact paths and flags
against the version of your harness before you rely on them.

## 4. Drive each step from config

Config holds every setting that can change without a change to the job. The prompt holds the job.

```yaml
# Illustration of the shape. The names are examples.
defaults:
  harness: claude-code
  limits: {wall_seconds: 900, max_turns: 40, max_usd: 2.00}
steps:
  classify:
    model: <exact model id>
    effort: medium
    tools: [list_dir, inspect_file]
    mcp_servers: [ingest-tools]
    grants:
      read: [data/raw]
      write: [runs/{run_id}/classify]
    output_schema: schemas/discovery.schema.json
    check: validators/discovery.py
    retries: 2
```

| Setting | Why it is config |
|---|---|
| Model and effort per step | A cheap model fits one step, a strong model another. The swap test: change the model and everything else still works. |
| Limits: wall time, turns, spend | The harness enforces a limit. A prompt only asks. |
| Tools and MCP servers per step | A step sees only the tools its job needs. |
| Grants: read paths, write paths, network, credential names | Least privilege, stated once and checked by the runtime. |
| Output schema and check | Code validates the same contract every run. |
| Retry limit | Code, not the model, decides how many tries a step gets. |

Put the model and provider behind one router function in code. The router picks the provider and the exact
model, applies fallback rules and counts tokens and cost. Nothing else in the code names a provider.

Record the SHA-256 of the config and of every agent file a run reads. A changed file then shows as a
changed input.

## 5. Tools and MCP

- **Few, general tools with simple interfaces.** Anthropic: "Give Claude general tools with simple
  interfaces … Avoid overlapping, single-purpose tools. Keep narrow tools that enforce a boundary or that
  testing shows are useful."
- **Descriptions do the routing.** With a clear prompt and good tool descriptions, the model reaches for
  your tool instead of improvising a script.
- **Bound every result.** Cap rows, characters and file sizes on the server side. An unbounded result can
  hang the transport or push the context out.
- **Summarize before you dump.** For tabular or metadata inputs, return per-field counts of distinct
  values, and value counts only for low-cardinality fields. The model reasons over structure without
  loading the data.
- **Return errors the model can act on.** Say what was wrong and what input would work.
- **MCP is an integration point, not a security boundary.** The host still owns trust, permissions and
  credentials.

The same MCP server works in Claude Code, Codex, the Claude and ChatGPT desktop apps, and an SDK client.
Build the tool once. The 2026-07-28 MCP specification made servers stateless and hardened authorization,
so a server can run behind an ordinary load balancer. A managed gateway can expose existing REST APIs and
functions as MCP tools. Amazon Bedrock AgentCore Gateway is one example.

## 6. Checks and retries

Every step ends at a check. A check returns pass or fail with a reason. A fail stops the item or returns
it to the step within its retry limit.

Classify every failure before you retry:

| Class | Examples | Action |
|---|---|---|
| Model-fixable | A path that does not exist, a missing field, an unknown enum value | Retry with the check's error |
| System | A bad credential, a changed input hash, a crashed tool, an unsupported input | Stop and report to a person |

Feed back what the check found, not a traceback. Show what passed, so the next attempt does not break it:

```text
RETRY (attempt 2 of 3). Fix the failures below.
PASSED (keep these):
  [+] paths_exist: every listed path exists
FAILED (fix these):
  [X] counts_valid: sample_A holds floats (max 4.237). Expected non-negative integers.
      -> Check the raw-counts layer instead of the main matrix.
```

Validate the record itself first: required fields, types, enum values, no duplicates. Then run the checks
on what it points to. A missing required field fails. Never fill it with a default that suits one case.

Write each validated result to disk after its step. A failed run then resumes from the last good step.

## 7. Guardrails

Prompts guide. The runtime enforces. A limit that matters lives outside the model.

- **Read-only inputs.** Mount raw data read-only in a sandbox (a container, or `bubblewrap` on Linux), so
  a stray write fails at the kernel.
- **Permission rules and hooks.** Deny rules and allow, ask or block hooks in the harness settings. Keep
  team hooks in the repo. Keep rules that must never switch off in managed settings that the user cannot
  change.
- **Least privilege.** Each step gets only the paths, tools, network hosts and credential names it needs.
- **Credentials stay outside.** Inject them at run time. Never put a key in argv, a prompt, a log or a
  transcript.
- **Isolated agent state.** Give a headless agent its own settings and state folder, so it cannot read or
  change the operator's.
- **Separation of duties.** The agent that wrote a change cannot approve it. A named person approves at
  every consequential boundary: production, money, deletion, anything outside the sandbox.

## 8. Run an agent headless

A coding agent CLI makes a capable model step before you have an SDK or a platform.

- **Pin the CLI version.** Event shapes and settings change between versions. Capture real output after
  each upgrade before you parse it.
- **Isolate the run from user settings.** For Claude Code, one working harness uses `--setting-sources
  local`, `--strict-mcp-config`, `--no-session-persistence`, `--disable-slash-commands` and
  `--permission-mode dontAsk`, with stdin from `/dev/null`. Without them, user settings, MCP servers,
  skills or memory leak into the run.
- **Ask for a structured stream.** Read the CLI's JSON event stream, not its prose. Read stdout and stderr
  in separate threads, or a full pipe blocks the process.
- **Enforce limits from outside.** A wall-clock kill, a memory limit and a disk limit, watched by the
  orchestrator. Kill child processes before the parent. Run the sandbox with `--die-with-parent`.
- **Start clean.** Delete stale outputs from earlier attempts before each run. A model reads what it finds.
- **Give it the listing.** Put a flat listing of the input folder in the prompt. It saves tool calls.
- **Treat a cap as a result.** A run that hits its turn or spend cap is a measured outcome, not a crash.

## 9. From a CLI agent to a platform

The parts below carry over unchanged when you move from a CLI agent to an SDK (Claude Agent SDK, OpenAI
Agents SDK), a graph engine (LangGraph) or a managed platform (Amazon Bedrock AgentCore, Microsoft
Foundry). Build them first.

| Part | Carries over? | What changes |
|---|---|---|
| Prompts, references and examples per step | Yes | Nothing |
| MCP servers | Yes | Nothing. MCP is an open standard. |
| Output contracts and validators | Yes | Nothing |
| Orchestrator logic: order, retries, checkpoints | Yes | Only the function that starts the model |
| Config per step | Yes | The keys map to the new harness's settings |
| Permissions, hooks, sandbox | No | Replace with the platform's policy, guardrail and isolation settings |
| Invocation and output parsing | No | Replace the CLI call and event parser with the SDK call |

Keep one function that starts the model, takes a prompt, tools and settings, and returns a handle. Swap
that function to move. Test the move on two or three known inputs before you trust it.

A graph engine such as LangGraph gives persisted state per node, resume from the last good node, and
human approval at an interrupt. Those are the same orchestrator duties as above, supplied by a library.

## 10. Checklist

Before you rely on an agent or a workflow, answer each question:

- Is there a clear objective and a stopping condition?
- Does this step need a model, or does code do it better?
- Is the model's task bounded to the real ambiguity?
- Are the inputs, outputs and side effects explicit?
- Are raw data and accepted outputs protected outside the prompt?
- Does the runtime enforce the limits that matter?
- Does every step end at a check, and are retries classified and capped?
- Can a failed run resume without repeating finished work?
- Are the model, tool, input, config and output versions traceable?
- Can another person review the evidence and reproduce the result?

When several answers are "no," the fix is rarely a better prompt. It is a clearer interface, a smaller
tool, a check, a permission boundary or a durable record.

## Sources

- Anthropic, *Unhobbling agent harnesses* (2026-12-08): measured cost of harness structure, and guidance on
  tools, delegation, limits and review. https://claude.dev/blog/unhobbling-agent-harnesses/
- Anthropic, *Best practices for Claude Code*: prompts and skills guide, hooks, deny rules and the sandbox
  enforce. https://code.claude.com/docs/en/best-practices
- Anthropic, *The AI-native SDLC playbook*: separation of duties, allow, ask or block hooks, managed
  settings. https://claude.com/resources/articles/the-ai-native-sdlc-playbook
- Agent Skills, the open `SKILL.md` format. https://agentskills.io
- Model Context Protocol specification. https://modelcontextprotocol.io/specification
- RinDig, *icm-architect*: the ICM method as an agent skill: steps as folders, one check per step, the walk
  test, the ladder against over-structuring. https://github.com/RinDig/icm-architect
- Van Clief et al., *Interpretable Context Methodology* (arXiv 2603.16021). https://arxiv.org/abs/2603.16021
- Amazon Bedrock and AgentCore Gateway: managed models, agent runtime, APIs exposed as MCP tools.
  https://aws.amazon.com/bedrock/
- LangGraph: graph-based orchestration with persisted state. https://github.com/langchain-ai/langgraph
