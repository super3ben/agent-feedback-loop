# Agent Feedback Loop

<p align="center">
  <img src="assets/banner.png" alt="Agent Feedback Loop" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/agent-feedback-loop"><img alt="npm version" src="https://img.shields.io/npm/v/agent-feedback-loop?style=flat-square"></a>
  <a href="https://www.npmjs.com/package/agent-feedback-loop"><img alt="npm monthly downloads" src="https://img.shields.io/npm/dm/agent-feedback-loop?style=flat-square&label=downloads%2Fmo"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/super3ben/agent-feedback-loop?style=flat-square"></a>
  <a href="https://nodejs.org/"><img alt="node >=24.15" src="https://img.shields.io/badge/node-%3E%3D24.15-339933?style=flat-square"></a>
  <a href="https://github.com/super3ben/agent-feedback-loop/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/super3ben/agent-feedback-loop?style=flat-square"></a>
</p>

<p align="center"><sub><b>Runtime version: 0.12.0</b></sub></p>

<p align="center"><sub><a href="README-zh.md">中文说明</a></sub></p>

**Agent Feedback Loop turns a user's dissatisfaction into a local, severity-aware
rule that returns on the next matching prompt.**

> [!IMPORTANT]
> **0.12.0**
>
> - **A live injection dashboard.** `agent-feedback-loop dashboard` serves a
>   loopback-only page (default `http://127.0.0.1:4780/`) that polls the control
>   store every 3 seconds: injections in the window, the recent injection feed
>   (project, session, family, severity, channel, document, same-session outcome),
>   per-family lifecycle state with deliveries and recurrences, and a daily
>   injection chart. It reads through the read-only snapshot path and never writes.
> - **A complaint now matches against the reply it complains about.** A complaint
>   is often a few words — the subject lives in the assistant reply being
>   complained about. The rules-block match text now includes the complained-about
>   reply (up to 1600 chars), so the lesson can expand on the complaint turn
>   itself. Measured over 90 complaint turns with a published lesson: 48 expanded
>   before, 6 more recovered and 1 lost after.
> - **Classifier verdicts carrying the reason now parse.** Models often emit
>   `{"reason": "…", "dissatisfied": true}` with the reason beside the verdict;
>   the parser required `dissatisfied` first and released every such reply as
>   `provider_invalid` (1,213 such releases in the live store). It now finds the
>   key anywhere and takes the last occurrence.
> - **The eval loop now covers the whole loop.** `eval/proactive-injection.mjs`
>   measures whether a lesson was in front of the model before the complaint;
>   `test/loop-simulation.test.mjs` runs the deterministic chain (complaint →
>   reviewer → publish → recurrence injection → unrelated prompt expands nothing);
>   `eval/loop-sim-real.mjs` runs the same chain with the real claude CLI and an
>   A/B behaviour arm against a project with no `.agent` at all.
>
> **0.11.1**
>
> - **The loop's closing edge is now recorded.** The every-turn rules block
>   writes a delivery row whenever lesson text actually reaches the model, so a
>   later complaint about the same family is recognised as a recurrence. Before
>   this, only the selector channel was recorded, and the families the block
>   exists for were invisible to recurrence and lifecycle.
> - **Demotion by recurrence now applies in selection.** Lifecycle states are
>   keyed by family key, and selection looked them up by document id, so the
>   0.5 weight for a recurred family had never taken effect.
>
> **0.11.0**
>
> - **Verification now acts on what it measures.** A `redundant` verdict
>   withdraws the always-on line; before this release the verify report was
>   never read, so nothing had ever demoted.
> - **Unmeasurable lessons get a review flag.** Families the marker scorer
>   cannot see are scored by the project objects they name and flagged for
>   review, instead of reported as a bare `unmeasurable`.
> - **The quoted-words marker is gone.** It rewarded restating the injected
>   block, so verification scores project objects instead.

## Why Agent Feedback Loop

- **Local, not remote.** Lessons are Markdown under `.agent/reflections/`; the
  control database holds lifecycle state, never lesson bodies.
- **The prompt never waits.** The hook records and returns at once, and the
  reviewer runs detached: a document published during a prompt can affect only
  a later matching one.
- **Complaints, not keyword lists.** Wordlist routes, a reason-first classifier
  for referent-backed prompts, and deterministic escalation when a reviewer
  keeps declining the same family.
- **Same-class lessons merge.** A recurrence strengthens one family line instead
  of duplicating documents (`src/reflection-document.mjs`,
  `src/rules-writer.mjs`).
- **Severity sets the bar.** A Major, Critical or Blocker publication earns its
  index line on the first occurrence (`SEVERITY_THRESHOLDS`,
  `src/rules-writer.mjs`); a family that never published waits for three
  recurrences (`src/update-rules-tier.mjs`).
- **Measured, not assumed.** `reflections verify` replays a trigger with and
  without the family's block; only a `redundant` verdict withdraws the line.

## See the loop

![One lesson, six steps, one loop](assets/loop.gif)

Green links close inside the code; the one amber dashed link does not. The
recurrence edge on the left is drawn thick, because it is the edge that closes
the loop. Every colour was read from `src/` at 0.11.0, not drawn from intent.

![Three scenes from one recorded run](assets/demo.gif)

Three scenes from one run. **Capture:** the hook takes a frustrated prompt and
returns while the reviewer keeps working. **Review and compile:** a document
lands in `.agent/reflections/`; **inject:** the next matching prompt gets it.

### Is the loop closed?

Yes — through the recurrence edge. A lesson that was actually delivered is
recorded, so when the same complaint comes back the system can see that it
recurred after the lesson was shown: the family is counted again, the recurrence
is attached to the next publication, and a family that never recurs fades and is
eventually retired. Six of the seven edges close in code. The exception is
inject → verify, which still runs by hand — and the two maintenance edges behind
it only fire once that verdict exists. The measurement is still a lower bound.

What changed: the every-turn rules block now records the families whose lesson
text it actually sent, after the host write succeeds
(`recordRulesBlockDelivery`, `src/control-store.mjs`), so recurrence is
measurable on both prompt channels.

**Closed**

- **capture → review → compile → inject.** The demo above is that path end to
  end: the hook logs and returns (`src/cli.mjs`), the reviewer publishes, the
  writer merges the family into a block (`src/rules-writer.mjs`), and the prompt
  path reads it (`src/selector.mjs`).
- **inject → recurrence → capture.** A delivered lesson is recorded on both
  channels that reach a prompt: the selector writes its emission row, and the
  rules block records the families whose text it sent. So the next complaint of
  the same family meets a prior delivery, is classified as a recurrence
  (`src/reflection-lifecycle.mjs`), and the reviewer's next result carries
  `effectiveness: recurrence_after_emission` (`src/reviewer-runner.mjs`). Before
  this, block deliveries were invisible, and the families that recur most — the
  ones the block exists for — were never counted as having recurred.
- **verify → lifecycle.** Only a `redundant` verdict demotes
  (`demotedFamiliesFromVerifyReport`, `src/update-rules-tier.mjs`). This is live
  since 0.11.0: before it, the verify-report read threw and nothing ever
  demoted (fixed in `8e3e469`).
- **lifecycle → compile.** A demoted or dormant family loses its always-on line
  the next time the block is rebuilt, which changes what the block contains; a
  family that has gone quiet long enough to be noise can be retired with
  `reflections lifecycle --apply`.

**Open**

- **inject → verify.** `verifyFamily` has one caller, the `reflections verify`
  command (`src/cli.mjs`). Nothing schedules it, so a project that never runs it
  never gets verdicts.
- **The measurement is a lower bound.** Verification scores whether an answer
  reproduces the lesson's terms and project objects, not whether behaviour
  changed (`src/lesson-verify.mjs`). A correct paraphrase can score zero.

## Quick start

```sh
npm install -g agent-feedback-loop
agent-feedback-loop install
```

The next prompt in Codex, Claude Code, or Gemini CLI goes through the hook: an
eligible complaint is captured in the background, and a later matching prompt
reads the lesson it produced. Wiring, uninstall, and diagnostics are under
[Install and diagnose](#install-and-diagnose).

## Feedback learning

1. A prompt hook captures eligible user dissatisfaction and immediately returns to
   the host.
2. A detached feedback reviewer may inspect bounded local evidence later.
3. A valid reviewer result becomes immutable project Markdown under
   `.agent/reflections/`.
4. A later matching prompt reads a small set of applicable Markdown documents.

The current prompt never waits for the feedback reviewer. Its publication cutoff is
fixed at prompt handling time, so a document published during that handling can
affect only a later matching prompt. The control SQLite database contains lifecycle
state, not lesson bodies. This is direct Markdown selection, not RAG.

### Natural-language dissatisfaction coverage

Recognizing dissatisfaction no longer requires a fixed negative keyword such as
"做错了" or "不合理". Three layers cover the gap between wordlists and judgment:

1. **Expanded wordlist routes.** Natural-language complaints — being asked to
   restate already-known information, frustration about a recurring problem, and
   rhetorical accountability ("how is this unknown again?") — are admitted for the
   detached full reviewer directly.
2. **LLM fallback classifier.** A message the wordlist misses but that carries an
   assistant referent goes to a detached binary classifier (`classify-feedback`),
   which answers reason-first and then `{"dissatisfied": true/false}`. Yes admits
   the job to the reviewer; no discards it. The classifier is told the agent's own
   excuse must not count as evidence the user is satisfied — a deflection ("连
   不通") cannot sway the verdict. Pure operation turns ("继续", "好的", "等等")
   skip the call entirely. Because the classifier runs per referent-backed
   prompt, codex invocations inject the same gateway routing the reviewer uses;
   without it every codex classification wedged until timeout.
3. **Deterministic escalation.** A reviewer that keeps declining the same
   recurring family — each time with a fresh excuse (post-hoc correction, "not
   deployed yet", prospective request) — no longer gets the last word: once a
   family has been declined 3+ times inside a 14-day window, the next decline is
   replaced by a synthesized Major lesson built from the accumulated decline
   summaries and published directly. A family that already has a published
   lesson is left to normal recurrence machinery instead of piling up duplicate
   meta-lessons.

   **DeepSeek Harness (`dsh`) coverage:** `install` ships a standalone native
   harness plugin (`dsh-plugin/`) and wires it into every profile under
   `~/.dsh/profiles/` the same way `dsh plugin add` does (node_modules symlink,
   `link:` dependency, `dsh.profile.bundles` registration) — no bridge package
   involved. The plugin feeds every prompt into `core-hook.sh`
   and injects the compiled rules context back into the harness. The harness
   exposes no transcript, so prompts from a dialect that cannot supply one go
   to the classifier instead of being silently dropped; prompts in sessions
   that can carry a transcript but have no referent yet (first turn) stay
   skipped. Reviewer and classifier subprocesses for dsh-sourced jobs run on a
   host CLI (claude, then codex, then gemini).

### From published lesson to later session

Publication is not delivery. Three channels carry a lesson forward:

- The reviewer contract treats the user's explicit statement of fact as a
  factual claim the agent must verify before contesting, and treats scope
  overreach as agent fault even when the agent later corrects it.
- Families that reach `Major+3` / `Critical+2` / `Blocker+1` occurrences are
  compiled into the managed block of `.agent/rules/feedback-loop.md`.
- The prompt hook injects that managed block into every prompt's context, so a
  rule that has recurred enough is seen each turn mechanically rather than
  depending on the model choosing to open the file. The block is layered, and
  only part of it is injected — see below.

#### The rules block is layered: index always, instructions on demand

The block holds two layers, and the file is deliberately allowed to be larger
than any single injection:

- **L0 — the index.** One line per family (`- family-key (N×)`), always
  injected. Its job is to guarantee nothing is ever invisible: every family this
  project has learned about is named on every turn, at roughly 40 bytes each.
- **L1 — the instructions.** The full text for each family: when it applies, what
  the incident was, and what to do differently. Only the sections the current
  prompt actually touches are injected, at most two per turn.
- **L2 — the reflection document.** The complete incident, under
  `.agent/reflections/`. Never injected; it is where a reader goes when L1 is not
  enough.

Measured on a live project, the previous flat design saturated one 6 KB block at
97%, demoted 12 of 16 families to a one-line heading with no instruction at all,
and still showed the same 6 KB to every turn regardless of what was asked. The
file now carries every family in full (17 KB) while a typical injection is
2–5 KB, and an ordinary turn that matches nothing costs about 800 bytes.

#### When a lesson is injected at all

L1 is gated on what the user is doing, not on whether the words look similar:

- **Shown when the user reports a problem or objects** — 「今天的日报没有发出去」,
  「你这个详细设计也太简单了」, 「之前密码不是给你了怎么又问我」. A lesson records a
  problem that was reported before, so this is its moment.
- **Held back for ordinary instructions** — 「把这个汇总报告存到 docs/ 下」,
  「继续做审美的也一样做完」. No lesson applies however many words overlap.

The distinction matters because lexical similarity cannot make it. Measured on
real messages, 「之前密码不是给你了怎么又问我」 and 「继续做审美的也一样做完」 scored
identically (2.4), and every threshold on the score traded one error for the
other, topping out at 15/21. Gating on the user's intent instead scores 39/40 on
40 real user messages. Holding back is cheap: L0 still names every family, and
the saved 2 KB would have been an instruction that did not apply.

Both channels obey the same gate — the layered block and the reflection-document
selector. Before that, gating only the block left the selector shipping two
unrelated documents (3 KB) on an ordinary instruction.

#### The rules block is a projection, not an accumulating log

The managed block is rebuilt from store state on every publication, so it cannot
grow without bound and nobody has to prune it. Four properties make that
automatic:

- **Merge.** Families are merged when their rendered bodies are identical. The
  family id hashes the reviewer's free-text `family_key` alongside its method
  class, so the same lesson arrives under a new id whenever the reviewer
  phrases the key differently. One live project carried seven such duplicates,
  36.6% of its block.
- **Merge on the incident, not the template.** Escalated families all carry the
  same `method_class` literal and the same boilerplate prose, so keying the merge
  on those collapsed seven unrelated problems into one section whose text
  described the review process rather than any of the seven. They are keyed on
  the user's own complaint instead.
- **Rank.** Families are ordered by severity, then occurrence count, then most
  recent recurrence. Without the third term a family hit 39 times months ago and
  never since outranks one hit five times this week.
- **Union the trigger conditions.** A family that recurs gets a new document per
  incident, and each records the words of the complaint it came from. Reading
  only the newest threw the rest away: one family had six documents, and the
  phrase users actually type lived in the oldest. All published documents for a
  family now contribute conditions.

#### A fact is a claim with a window, not a permanent truth

An index line can carry a short fact, and that fact is what makes the entry
actionable rather than merely named. But a fact decays: guidance that was
correct in November was wrong in October, because the constraint it described
had changed under it. Nothing in the block used to distinguish those two states.

Index facts now carry their age in three steps:

- **Current** — confirmed within 90 days. Stated flatly.
- **Stale** — 90 to 120 days. The text stays, plus 可能已过期·先验证. Deleting it
  would throw away what was learned; the warning is what changes.
- **Dormant** — past 120 days with no recurrence and nothing live. The fact is
  withdrawn but the family keeps its name, so the lesson is still discoverable.

Dormancy is gated: if more than 30% of recent review jobs failed to classify,
the pipeline cannot tell "quiet" from "not observed", and nothing is marked
dormant. A family with no datable evidence is marked stale, never dormant —
absence of a date is not evidence of age.

#### Same class, one document

One file per reviewed incident means a class the user keeps hitting arrives as N
near-identical documents, each competing for the same injection budget as a
genuinely different lesson. Documents whose mistake class matches are collapsed
into one at read time — never on disk, so the delivery log's document hashes
stay intact — with the newest document's instructions winning within a family
and method changes unioned across families, capped at five.

#### What each turn actually received is recorded

Every injection writes a telemetry row — which families were expanded, at what
score, how many bytes went out, and why the gate did or did not open
(`not_a_problem`, `no_match`, `no_distinctive_term`). Reading it:

```bash
sqlite3 ~/.agent/feedback-loop-data/store/control.sqlite3 \
  "select value from store_meta where key like 'injection_telemetry:%' order by rowid desc limit 5;"
```

This exists because every previous change to the selection logic had to be judged
on a hand-labelled corpus, and that corpus turned out to contain 11 of 47 rows
whose text appears verbatim inside the documents being searched — the measurement
flattered itself by about 17 points, and no smaller difference was distinguishable
from noise. Real traffic is the only place the answer exists.

`doctor` reports the block under `status.rulesBlock` with two separate flags:
`saturated` (the projection reached its ceiling — working as designed) and
`overBudget` (the file no longer matches what the writer produces). Neither
asks you to clean anything up.

### Reviewer provider environment

The detached reviewer runs the host CLI (`codex`, `claude`, or `gemini`) in a
scrubbed environment. Only `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`,
and `TZ`, plus any `AFL_REVIEW_*` variable, reach the reviewer process. A CLI that
authenticates from its own persistent credentials (for example `~/.codex/auth.json`
or a token in `~/.claude/settings.json`) works with no extra configuration, because
that state is loaded by the CLI itself rather than inherited from the shell. Only a
provider that authenticates purely through shell environment variables — such as an
`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` pair exported into the shell rather than
stored in the CLI's own config — needs those names passed through
`AGENT_FEEDBACK_LOOP_REVIEWER_ENV_ALLOWLIST` (a comma-separated allowlist whose value
must also list `AGENT_FEEDBACK_LOOP_REVIEWER_ENV_ALLOWLIST` and
`AGENT_FEEDBACK_LOOP_REVIEWER_TIMEOUT_MS` themselves so they survive into the detached
process). The per-review timeout defaults to 300000 ms and the claim lease scales
from it, so a big-evidence review that legitimately runs minutes is not cut off
mid-generation or discarded as lease-lost; raise it further with
`AGENT_FEEDBACK_LOOP_REVIEWER_TIMEOUT_MS` when a real provider needs longer.

## Install and diagnose

Node.js 24.15 or newer is required. Ask for authorization before a real global
installation or any change to a real HOME configuration.

```sh
npm install -g agent-feedback-loop
agent-feedback-loop install --dry-run
```

Use a temporary HOME first; this installs a disposable runtime and schema without
changing real user configuration:

```sh
tmp_home="$(mktemp -d)"
agent-feedback-loop install --home "$tmp_home"
agent-feedback-loop doctor --home "$tmp_home" --live
agent-feedback-loop uninstall --home "$tmp_home"
rm -rf "$tmp_home"
```

Installation copies package assets, selects the runtime, migrates the selected
control schema, and configures the prompt hooks. It does not register Stop/AfterAgent
hooks, start a service, or create a learning reader.

### Releasing

Releases are cut locally and published by CI, never by a stored credential:

```sh
node scripts/publish.mjs              # verify, push main, tag vX.Y.Z, wait for CI
node scripts/publish.mjs --dry-run    # every check, push and publish nothing
```

The tag triggers `.github/workflows/publish.yml`, which re-runs the suite,
re-runs the tarball guard, skips a version already on the registry, publishes
with `--provenance`, and polls until the registry actually serves the new
version. Authentication is an OIDC exchange between GitHub and npm: there is no
`NODE_AUTH_TOKEN`, no `_authToken` in `~/.npmrc`, and nothing to rotate.

This matters because npm is retiring 2FA-bypass tokens for direct publishing —
account changes since August 2026, direct publishing from January 2027. A local
token is no longer a durable release path, so the workflow token is the release
identity instead. A release is traceable to one immutable tag by construction.

One-time setup lives on npmjs.com, not in this repository: Package → Settings →
Trusted Publisher → GitHub Actions, workflow `publish.yml`. Until that binding
exists the publish step fails 404/401, which is the expected symptom of a
missing binding rather than a broken workflow.

The same release also publishes the dsh plugin, `agent-feedback-loop-dsh`, from
`templates/dsh-plugin`, under its own tag `dsh-v<version>` and its own workflow,
`publish-dsh.yml`. Before anything is pushed the script asserts that the
plugin's version equals this package's, because the two must move together — a
plugin left on an old version keeps serving old behaviour from the marketplace.
That package needs its own trusted publisher binding on npmjs.com (workflow
`publish-dsh.yml`) before its first OIDC publish, exactly the one-time setup
`publish.yml` needed.

`node scripts/marketplace.mjs` refreshes the dsh marketplace entry separately.
It opens a pull request from this account's fork of the marketplace repository
and never writes to its `main`; it runs on ordinary `gh` credentials, so it is
not part of the release workflow.

### DeepSeek Harness (`dsh`)

The dsh plugin is listed in the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)
marketplace (`memory` category): [entry](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/data/plugins/super3ben__agent-feedback-loop--templates-dsh-plugin.yml).

If a dsh home exists (`~/.dsh/profiles/`), `agent-feedback-loop install` also
wires the standalone native plugin into every harness profile: it copies the
plugin to `<packRoot>/dsh-plugin/`, links it into the profile's `node_modules`,
adds a `link:` dependency, and registers it in `dsh.profile.bundles` — the same
end state as `dsh plugin add`, and idempotent across reinstalls. The plugin is
activated by its own bundled patch layer; `install` never writes into the
profile's `cordis.patch.yml` (a manual row there collides with the bundle layer
on the loader entry id and the harness refuses to boot). Installs from before
bundle registration are migrated automatically: the managed patch row they
wrote is removed.

Restart the harness after installing so the running instance picks the plugin
up. The dsh home follows the install home (`~/.dsh` for the real user); pass
`--home` with a disposable directory to try the wiring without touching a real
profile.

The message the plugin injects carries a `source` whose `kind` must be a
producer-owned kind — `plugin:<package>` — not the retired
`{ kind: "plugin", plugin }` wrapper. DSH's durable session format owns that
syntax: format v4 rejects the wrapper during row admission
(`format v4 message requires a producer-owned source kind`), and the throw ends
the whole turn, so the user sees a failed turn with no assistant message at all.
The plugin reads the session's format version and emits the matching shape, and
falls back to the v4 form when the version is absent — guessing "old" recreates
the failure, while guessing "new" at worst emits a kind a v3 log tolerates.

`doctor` returns `{ version, status }`. `status.ready` remains the prompt/Markdown
pipeline gate.

Package presence and a static doctor result are not proof of live provider success
or production effectiveness.

## Reflection housekeeping

Two read-mostly commands manage the published reflections directory:

```sh
agent-feedback-loop reflections effectiveness --project /abs/project
agent-feedback-loop reflections archive --project /abs/project            # dry run
agent-feedback-loop reflections archive --project /abs/project --apply    # move files
```

`effectiveness` answers "is this lesson doing anything" from the delivery log and
the review history, and reports each family as `never_delivered`,
`recurred_after_delivery`, `too_early_to_tell`, or `quiet_since_delivery`. Its
output is labelled `causality: correlation_only`: a quiet family may mean the
lesson worked, or that the same kind of work never came up again. Do not read it
as proof of effect.

`archive` retires documents that are **both** older than `--after-days` (default
30) **and** have never been delivered to a session, moving them to
`reflections/archive/`. Delivered documents are left alone regardless of age. It
is a move, not a delete, and it defaults to a dry run.

## Injection dashboard

A local, live dashboard answering "which reflections were injected during sessions,
and did the same complaint come back afterwards":

```sh
agent-feedback-loop dashboard                    # http://127.0.0.1:4780/
agent-feedback-loop dashboard --port 4780 --open
agent-feedback-loop dashboard --project /abs/project --window 30
```

It binds loopback only and reads the control store through the read-only snapshot
path; the page polls `/api/dashboard` every 3 seconds. It shows:

- injections in the window, sessions and families covered, rules-block prompts and
  bytes (full/compact split);
- the recent injection feed (time, project, session, family, severity, channel,
  document title, same-session outcome);
- per-family effect: lifecycle state (`preempted`, `recurred`, `dormant`,
  `too_early`, `never_delivered`), deliveries and recurrences;
- recent sessions and a daily injection chart.

"Quiet in the same session" and `preempted` are correlation signals, not proof of
causation; "recurred" means a complaint of the same family arrived in the same
session after the lesson was already shown there.

## Legacy data export

The legacy export of feedback data remains explicit and source-read-only:

```sh
agent-feedback-loop legacy-export --source-db /absolute/legacy.sqlite3 \
  --output-dir /absolute/export --dry-run
agent-feedback-loop legacy-export --source-db /absolute/legacy.sqlite3 \
  --output-dir /absolute/export --apply
```

For prompt-hook rollback, inspect `agent-feedback-loop uninstall --dry-run`, then
run `uninstall` only with approval. It leaves hooks disabled while preserving durable
control data and keys unless the operator separately removes them.

## Evidence states

Code tests, package inventory, a temporary installed runtime, and production
effectiveness are separate evidence states. Passing an earlier state must not be
reported as a later one.

Structured logs contain only fixed event names, bounded reason codes, counters, and
opaque identifiers or hashes. They do not contain raw prompts, diffs, reviewer
bodies, tokens, or absolute project paths.
