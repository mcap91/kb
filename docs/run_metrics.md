<!-- BEGIN kb-managed -->
Managed by kb — edits inside this block are overwritten by `kb bootstrap` / `kb sync-contract`; edit outside the markers.

# Run metrics and evals

A reference for what to record when a model or an agent does work, and how to measure whether that work
is right. It applies to every run that calls a model: an agent session, a workflow step, a pipeline step
with a model inside it, and an eval. Each metric carries the reason it exists. The metrics do not depend
on one provider or one harness.

## Values

| Term | Meaning | Why |
|---|---|---|
| Measured value | A value from the system that ran the work: the harness, the tool layer or the run's clock. | Only a measured value is evidence. |
| Self-reported value | A value an agent states about its own work. Label it as such. It is not a measurement. | Agents misreport counts, times and outcomes. |
| Estimated value | A value a person or an agent estimates, such as hours of manual work saved. Keep it apart from measured values. | An estimate mixed into measured totals makes every total unreliable. |
| Unknown value | Null, with a reason. Zero means an observed zero. | A silent zero reads as a real result. |
| Attempted call | Each model call counts once, including failed, held, retried and corrected calls. | Failed and retried work costs money and time too. |
| Coverage | For a sum over calls, items or runs: how many had a known value, written k/n. | A partial sum is not the total. |
| Turn | One model response. | Turns measure how much back-and-forth a job took. |
| Transcript | The saved sequence of model responses, tool calls and tool results of one call. | Most failures are explained only by the transcript. |

No metric, log, transcript copy, status line, report or commit holds a credential.

## 1. Run metrics

Record these for every run that calls a model or an agent.

| What | Grain | Why |
|---|---|---|
| Run identity: run ID, Git commit, config hash, SHA-256 of each input file and agent file | run | A result is only reproducible if its exact inputs are known. A changed file shows as a changed hash. |
| Live progress: one timestamped line per step, written and flushed as it happens | run | A person or an agent can watch a long run with `tail -f`. An empty log during a run is a bug. |
| Route, requested and observed model and effort, harness version | call | The harness can switch models or versions. The observed value is the one that ran. Record a reason for each missing observation. |
| Tokens: input, cache read, cache write, output, reasoning | call, summed per item and run | Tokens drive cost and context use. Cache reads cost less than fresh input, so keep them apart. |
| Cost in USD, with its source | call, item, run | Cost decides whether a design is worth running. See section 3 for the rules. |
| Turns | call, item, run | A rise in turns often shows a confused prompt or a missing tool. |
| Tool calls: name, arguments, error, refusal or permission denial, count per tool | call, run | Shows what the agent did, which tools it never used, and where it was blocked. |
| Wall time: start and end in UTC, and duration | call, item, run | Time is the second cost. UTC keeps runs on different machines comparable. |
| The harness's own durations (total and API time), next to the wall time | call | The gap between wall time and API time is time spent in tools and waits. |
| Streaming timing: time to first token, time to last token, output tokens per second | call | Latency matters to people who wait on the agent. |
| Wall time per stage (for example setup, agent, checks, delivery, cleanup), each with status, start, end and duration | run | Shows whether the model or the machinery around it holds the time. |
| Context occupancy: tokens in the context against the window size | call | A full context degrades the model's work before it fails outright. |
| Limits: each configured limit (wall seconds, USD, turns), the elapsed value, and the limit that stopped the call | call | A run stopped by a limit is a measured outcome. It needs the limit beside it to be read. |
| Grants: isolation, tools, data mounts and credential names the call received | call | Proves least privilege after the fact. |
| Refusals before work starts: code and message | run | A refused run costs nothing but still needs a reason a person can act on. |
| Checks run by code: command, exit code, signal, timeout, duration, output tail, result | check | Shows that a check ran and what it saw, not only its verdict. |
| Outcome per item, from the saved result or the resulting state, with a code from a closed list and its cause | item | A closed list of codes can be counted. Free text cannot. |
| Files the run wrote, each with its SHA-256 | item, run | Ties every output to the run that produced it. |
| Transcripts and session files, copied into the run folder with SHA-256. A missing one is a failure. | call | Scoring, review and replay all read the transcript later. |
| Wrong items: count and kind (validator codes, grader verdicts), and where they arose | item, run | Shows which step produces errors, so the fix goes there. |
| Help requests and unclassified items an agent files, with its reason | item | Shows where the agent lacked information or a rule. |
| Traces as OpenTelemetry GenAI spans (`gen_ai.*`) | call | One standard trace format works with many observability tools. |

Each item links to its inputs, calls, transcripts, written files and grades. One item can be followed from
start to end.

## 2. Where the records go

| Record | Holds | Written |
|---|---|---|
| Run record | Identity, config, stage times, totals, refusals | Atomically at the end: write to a temp file, then rename |
| Progress log | One line per step | As each step happens |
| Call record | Model, tokens, cost, timing, limits, grants per call | When the call ends |
| Tool events | One line per tool call | As each call happens |
| Item ledger | Outcome per item | When the item ends |
| Run folder | Transcripts, check output, written files | During the run |
| Run report | Wrong items, help requests, sums with coverage | Built from the records after the run |

Keep run data outside the code repository. A run folder that a cleanup job deletes is not durable: copy
transcripts that must last, with their hashes, to a durable data store.

## 3. Cost

A rate table holds the per-million-token rates for each model a run can select. Each row names its source
and the date it was read. A rate-table cost is an estimate, and a provider invoice can differ.

| Case | Cost value | Label |
|---|---|---|
| Provider-reported tokens and an exact rate-table row | Tokens times the rates | `rate_table` |
| No row for the model | Null, even when the harness reports a total | `RATE_UNAVAILABLE` |
| A row exists, but the usage does not reconcile | The harness's own total | `cli_reported`, with the reason |
| Neither | Null | The reason |
| A proven rejection before any inference | Zero | The reason |

Record the harness-reported cost as its own value next to the rate-table cost. A run with a null cost still
completes. Cost per correct or accepted item is null when its denominator is zero.

A subscription login is not billed per token. Its rate-table cost is a shadow cost: what the same tokens
would cost on the API.

## 4. Evals

An eval measures agent behavior on fixed tasks with clear success criteria. Without evals, a team fixes one
failure, creates another, and cannot tell a real regression from noise. An eval run records the run
metrics above and the eval metrics below.

| Term | Meaning (Anthropic's definitions) |
|---|---|
| Task | "A single test with defined inputs and success criteria." |
| Trial | "Each attempt at a task." Models vary, so a task runs several trials. |
| Grader | "Logic that scores some aspect of the agent's performance." One task can have several graders. |
| Transcript | "The complete record of a trial, including outputs, tool calls, reasoning, intermediate results." |
| Outcome | "The final state in the environment at the end of the trial." |
| Eval harness | Runs the tasks, records every step, grades and sums the results. |
| Agent harness | The system that makes a model act as an agent. The eval tests both together. |
| Suite | A set of tasks that measures one capability or behavior. |

### 4.1 Design the tasks

| Practice | Why |
|---|---|
| Start with 20 to 50 tasks from real work and real failures. Start from the checks you already run by hand. | A small real suite beats a large invented one, and it can start now. |
| Write each task before the run: inputs, start state, instructions, success criterion and a reference solution. | A reference solution proves the task can be solved and the grader is set up right. |
| Make each task clear: "two domain experts would independently reach the same pass/fail verdict." | An unclear task measures the grader's guess, not the agent. |
| Balance the suite: include tasks where the right behavior is to act and tasks where it is not to act. | "One-sided evals create one-sided optimization." |
| Include tasks whose right answer is "not found". | An agent that always answers will guess when the evidence is missing. |
| Screen each question closed-book first: the same model, no tools, answering from its own knowledge. | A question it answers without tools tests memory, not the agent's work. Rewrite it or drop it. |
| Keep tasks that tune a prompt or a grader apart from tasks that measure it. | A prompt tuned on its test set looks better than it is. |
| Isolate each trial: a clean start with no files, caches, Git history or answers from other trials. | Shared state causes correlated failures or inflated scores. |
| Run the agent through its normal entry point and harness. Record each difference from normal use. | The eval must measure the agent people actually use. |
| Fix retries, trials per task and spend before the run. | Settings changed mid-run make results incomparable. |
| Give each task an ID and the reason it exists. | Each failure then points back to the behavior it tests. |

### 4.2 Grade the result

| Grader | Methods | Strengths | Weaknesses |
|---|---|---|---|
| Code | String match, fail-to-pass and pass-to-pass tests, static analysis, state checks, tool-call checks, transcript limits (turns, tokens) | Fast, cheap, objective, repeatable | "Brittle to valid variations." It can reject a valid answer of a different form. |
| Model | Rubric, natural-language assertions, pairwise comparison, reference answer, several judges | Flexible, handles open answers | Not deterministic. Needs calibration against human grades. |
| Human | Expert review, spot checks, A/B tests, agreement between annotators | The reference for quality. It calibrates the other graders. | Slow and expensive |

Rules for graders:

- **Grade the outcome.** "Grade what the agent produced, not the path it took." Check a tool call or a step
  order only when the task needs it.
- **Give partial credit** when a task has several parts. An agent that gets three of four parts right is
  better than one that fails at once.
- **Give a model grader a way out.** Ask it to return "Unknown" when the evidence is thin.
- **One judge per criterion.** Grade each dimension with its own isolated model judge, not one judge for all.
- **The model proposes, code decides.** A model grader returns labels and quotes. Code checks that each
  quote exists in the source before it counts.
- **Make it hard to game.** A grader passes only work that does the task, never a claim that the task is done.
- **Test the grader before use.** Run it on one good result and one result with a known defect.
- **Version every rule.** A changed task or grader gets a new version. Old grades stay. Saved results get a
  regrade.

### 4.3 Grounded answers and "not found"

A research or question-answering agent must ground each fact in evidence it retrieved. These rules make
that measurable:

- **An answer earns credit only with evidence.** A fact counts when the answer states it, cites a record,
  and a tool actually returned that record during the trial. A matched fact without that support is
  *unsupported*, and an answer with material unsupported additions fails.
- **"Not found" earns credit only after a search.** On a task with no answer in the evidence, the right
  status is "not found", and it counts only if the agent ran at least one relevant search first. A lucky
  "I don't know" fails.
- **The status is explicit.** The agent returns "answered" or "not found" as a field, not as prose.
- **Forbidden content counts against the answer.** A task can list strings that must not appear, such as a
  common wrong answer.
- **Memory is not evidence.** A fact the agent could only know from training, with no record that shows it,
  fails as a memory link.

Anthropic names three checks for research agents: "Groundedness checks verify claims are supported by
sources, coverage checks define key facts a good answer must include, source quality checks confirm
consulted sources are authoritative."

### 4.4 Checks by agent type

| Agent | Grade with | Extra parts |
|---|---|---|
| Coding | Tests (fail-to-pass, pass-to-pass), static analysis, state checks, transcript metrics | A stable test environment |
| Conversational | End-state checks plus rubrics for task completion and interaction quality | A second model that plays the user. Record its cost and its version. Turn limits and latency. |
| Research | Groundedness, coverage of key facts, source quality | Frequent calibration of rubrics against experts |
| Computer use | The resulting state of the files, apps or pages | A real or sandboxed environment. Screenshots cost fewer tokens than the page source, and take more time. |

## 5. Eval metrics

| What | Grain | Why |
|---|---|---|
| Suite name and version, capability or regression eval | run | Results compare only within one suite version. |
| Task ID, arm (configuration), replicate number of each trial | trial | Lets one trial be found and run again. |
| Versions of prompts, inputs, tools, model settings, answer keys and graders | run | A changed part explains a changed score. |
| Grade per trial: grader kind and version, verdict per criterion, evidence cited | trial | A verdict without its evidence cannot be checked. |
| Combined score and the rule that combines the criteria | trial | The rule decides what "pass" means. |
| Attempted, assessed and unassessed task counts | run | A score over the assessed tasks alone hides the tasks that never ran. |
| pass@k and pass^k, with k, the success criterion, the task count and incomplete groups | run | pass@k: the chance of at least one success in k trials. pass^k: the chance that all k succeed. |
| Fact recall, unsupported facts and valid citations | trial, run | Measures grounding, not only correctness. |
| "Not found" correct, "not found" without a search, and false "not found" on answerable tasks | run | Shows whether the agent abstains for the right reason. |
| Error rate per error kind: affected, assessed and unassessed items | run | Each kind needs a different fix. |
| Checker accuracy: missed defects over defective cases, false alarms over valid cases | run | A check that misses defects gives false confidence. |
| Tasks with zero passes over many trials | run | "A 0% pass rate across many trials is most often a signal of a broken task, not an incapable agent." |
| Tasks where the simplest configuration already scores full marks | run | Such a task does not separate the configurations. |
| Cost per task across all its attempts, and cost per accepted item including failed work | task, run | The cheap configuration that fails often is not cheap. |
| Cost and time per role: agent, repair, grader, simulated user, human review | run | Shows where the eval's own money goes. |
| Grader agreement with human grades on held-out cases | grader | Proves a model grader can stand in for a person. |
| Turns, reported but never used for correctness | trial | A slower correct answer is still correct. |

**pass@k and pass^k.** From n trials of a task with c successes, estimate pass@k as 1 - C(n-c, k) / C(n, k)
and pass^k as C(c, k) / C(n, k). C is the binomial coefficient. pass@k rises with k, and pass^k falls with
k. At 75% per trial, pass^3 is about 42%. "By k=10, they tell opposite stories."

## 6. Eval reports

Build the report from saved evidence after the run, with its own command. The report never calls a model,
so a rerun of the report on the same files gives the same bytes. It holds measurements only. Its reader
decides what they mean.

| Part | Content |
|---|---|
| Lead line | How many tasks were scored, how many passed, how many were not scored |
| Comparison | Baseline and candidate side by side on the same tasks |
| Spread | The variation across trials. A difference smaller than the spread is not a result. |
| Rates | A rate with a zero or unknown denominator is null with a reason. |
| Failure kinds | Execution failures, wrong results and grading failures, each counted apart |
| State of each task result | Missing, stale (its inputs changed), not scored (and why), or scored |
| Flags | Isolation failures, non-zero exits, unsupported facts, forbidden hits, unavailable cost |
| Evidence | Every answer beside its score, with cited and required records marked |

Cache each task result by a hash of everything that determines it. A changed answer key or a new task then
reruns only the results it affects, and a regrade costs nothing.

## 7. Keep a suite healthy

- **Capability and regression evals.** A capability eval measures what the agent cannot yet do well. It
  starts at a low pass rate. A regression eval measures what the agent did before. It stays near 100%.
- **Saturation.** At 100%, a suite finds only regressions: "large capability improvements appear as small
  increases in scores." Move its tasks to regression use, and add harder tasks.
- **Read transcripts.** Read passes, fails and disputed grades. "Failures should seem fair: it's clear what
  the agent got wrong and why." If a fail is unfair, fix the task or the grader.
- **Retry, replay and regrade are different.** A retry belongs to its trial. A replay reuses a saved result
  and adds zero calls. A regrade adds a grade, not a trial.
- **Ownership.** Each suite has one owner. Each new failure in real use becomes a task.
- **Write the eval first.** "Build evals to define planned capabilities before agents can fulfill them,
  then iterate until the agent performs well."
- **Upgrade models by measurement.** With a suite in place, a new model is tested in days, not weeks.

## 8. Beyond automated evals

An automated eval is one layer. The others catch what it misses.

| Method | Gives | Costs |
|---|---|---|
| Automated evals | Fast, repeatable checks on every change | Upfront work and upkeep. It can create false confidence. |
| Production monitoring | Real user behavior and failures the suite lacks | Reactive and noisy. It needs instrumentation. |
| A/B testing | Real user outcomes with confounds controlled | Days or weeks. It tests deployed changes only. |
| User feedback | Real examples of unexpected problems | Sparse, and skewed toward severe issues |
| Manual transcript review | Intuition and subtle issues | Time. It does not scale. |
| Systematic human studies | Reference judgments that calibrate model graders | Slow and expensive |

Anthropic: "The most effective teams combine these methods: automated evals for fast iteration,
production monitoring for ground truth, and periodic human review for calibration."

## 9. Tools

Tools carry the records above. They do not replace the tasks. Anthropic: "they're only as good as the eval
tasks you run through them."

- **OpenTelemetry GenAI semantic conventions.** The standard span and attribute names for model calls. Many
  tracing tools read them.
- **LangSmith.** Tracing, offline and online evals, and monitoring. It accepts OpenTelemetry traces, so it
  works with stacks other than LangChain. The client SDK is open source. The platform is closed source.
- **Langfuse, Braintrust, Arize Phoenix, Harbor.** Named by Anthropic. Langfuse is a self-hosted open-source
  option. Harbor runs agents in containers at scale.
- **Microsoft eval-guide.** A five-stage eval lifecycle (discover, plan, generate and baseline, run,
  interpret and improve) packaged as agent skills, written for Copilot Studio agents.
- **Anthropic's eval cookbook.** A worked example of code, human and model grading.

## Sources

- Anthropic, *Demystifying evals for AI agents* (2026-01-09). https://www.anthropic.com/research/demystifying-evals-for-ai-agents
- Anthropic, *Building evals* (cookbook). https://platform.claude.com/cookbook/misc-building-evals
- OpenTelemetry, semantic conventions for generative AI. https://opentelemetry.io/docs/specs/semconv/gen-ai/
- LangSmith. https://smith.langchain.com/
- Microsoft, *eval-guide*. https://github.com/microsoft/eval-guide
- Chen et al., *Evaluating Large Language Models Trained on Code* (2021): the unbiased pass@k estimator.
  https://arxiv.org/abs/2107.03374
- Yao et al., *τ-bench* (2024): the pass^k metric for consistency across trials. https://arxiv.org/abs/2406.12045
<!-- END kb-managed -->
