# The Office Evals domain

An **experiment** describes work we can repeat. A **question** describes what we
want to learn. The link between them is **evidence**: the work we observed and
the assessments we can trace back to it.

## One run, two questions

The [offline code review](fixture/README.md) starts with a rule: orders of 50
or more ship free. The checkout charges 5 on an order of exactly 50. Two copies
of the same review skill differ in one guide. One suggests a typical purchase;
the other asks the reviewer to check equality at each limit.

```mermaid
flowchart TD
    E[Code review experiment] --> R[One run: free shipping]
    R --> A[Trial: basic guide]
    R --> B[Trial: boundary guide]
    A --> GA[Basic review and grade]
    B --> GB[Boundary review and grade]
    GA --> Q1{Does boundary guidance help?}
    GB --> Q1
    GB --> Q2{Does review catch known bugs?}
```

The first question compares both scores. The second selects only the boundary
setup and measures the fraction of known defects found. Its target is 80%.
Both questions use the same boundary review and grade. That gives us two ways
to interpret one observation, with no extra review, judge call or charge.

The check passes when it reproduces the incorrect fee. The reviewer still has
to **identify** the defect to earn credit. The fixture scripts the replies and
usage. It demonstrates how to count evidence; it cannot tell us which skill
works better. Its results stay separate from live answers.

## What we run

| Term | Meaning |
| --- | --- |
| Experiment | A repeatable task or family of tasks with a process for doing and assessing the work. The CLI and stored records use `eval` to refer to an experiment. |
| Case | One concrete task: the request, starting inputs and criteria for recognizing a good result. A coding case can pin one or more repositories. |
| Setup | The conditions under which we attempt a case, such as the provider, model, effort, instructions, skills and available tools. A **variant** names a setup in the library. An **axis** names a property we vary, such as effort. |
| Run | One recorded batch of work for an experiment. A run may cover several cases, setups and repetitions, and may finish with gaps. |
| Trial | One case under one setup for one repetition within a run. A repetition gives the same combination another opportunity. |
| Session | One agent conversation. A reviewer can delegate to a child session. Both sessions contribute to the same trial. |
| Role | The job a participant performs, such as reviewing or judging. The same model can perform different roles. |

A model comparison needs the **model and effort** together. Changing a skill
and a model at the same time tells us about the combined setups. It cannot
isolate the effect of either change.

## What counts as evidence

A review, a tool result, a change to a file and an elapsed time are observations
about work. An **assessment** records what a particular judge concluded about
specific saved work under a particular grading method.

- **Available, advertised, loaded and followed** are different claims about a
  skill. A successful load proves access to the instructions. Look at the
  resulting work to judge whether the agent followed them.
- **Checks** test explicit conditions. An **answer key** describes expected
  findings or a clean case. A supported extra finding can be valid even if
  the key omits it.
- A **rubric** tells a judge how to assess an output. A **panel** selects the
  judges: those **required** to vote and, optionally, others whose saved votes
  also count. A **draw** is one judgment opportunity for a judge. Repeated draws
  on the same review leave the number of independent cases unchanged.
- A **score** assesses a review against a rubric. One blinded request can
  grade several outputs. A **pair vote** expresses a preference between two
  matched reviews, possibly from different runs, or no preference. A
  **listwise judgment** places a matched group in ordered tiers, allowing
  shared places. A ranking implies relative positions within that group.
  Neither a ranking nor two scores record what the judge would choose if
  shown just two reviews for a pair vote.
- **Cost and time** belong to the work that incurred them. Separate doing the
  task from judging it. A failed attempt can consume resources without adding
  a usable observation. An unknown price stays unknown.

### Feature builds

A **build** is a trial whose result is a patch. Its **checks** decide whether the
patch does what was asked; an **essential** check must pass. Three outcomes follow:

- **Passed**: every essential check passed. Only these builds are reviewed.
- **Failed**: the model is responsible, for example a failed essential check, no
  change or running out of time. A failed build is shown as failed and gets no scores.
- **No result**: nobody can say, for example a check that didn't run, checks that
  changed since, a provider error, an interruption, a used-up quota or a different model
  answering. None of these lowers a model's share of passed builds. A patch that names the
  checks also has no result until someone has looked at it and accepted it.

A **lens review** is what one judge says about a finished build. The judge gets the
builds of one feature as folders it can read and run, without names, builder messages,
costs or check results. It scores each build from 1 to 5 on each **lens**, such as
Simplicity or Tests, or says it can't tell.

- A lens is a separate question with its own scale. Scores are never added up or
  averaged across lenses, so a question about builds describes each model and names no
  winner. Edge cases and Tests lose points for too much as well as too little.
- Each lens has a version. Adding or rewording one never retires the scores of another.
- A **problem** is something that would matter in real use: who hits it, how likely it is
  and what it costs. A judge reports at most three per build.
- A problem is **proven** when the runner repeats it on that build and not on the
  unmodified start or without the blamed file, and all of those runs worked properly. It is
  **not reproduced** when a rerun doesn't show it, and **not proven** when there is nothing
  that could settle it.
- A score lowered for a problem that isn't proven keeps the judge's number and its reason,
  and is marked. It isn't **counted**: no average, disagreement or summary uses it.
- A review counts only for the judge that gave it. One answered by another model, or by a
  mix, is kept with its reason and cost, and that judge is still missing. The same holds
  for scores, pair votes, rankings and ordinary reviews.
- A session that ended badly counts for nothing. A reply it had already written is kept to
  read and marked **Not counted**.
- A judge is its model and agent. Renaming its ID keeps its scores.
- A **merge pick** is the one build a judge would merge, or none.
- A GPT and a Claude judge are always asked and see the builds in opposite orders. A
  judge's score for its own family is labelled.
- One judged build per model and feature is **Too early**, whatever minimum the question
  sets. After that the question has a **Profile**.
- A build carries the name of the version that answered, such as Opus 5.6, even when an
  alias was requested. Versions are never pooled: only the newest one's builds count
  towards an answer, and the rest are listed as an **older version**.
- If the model that answered wasn't recorded, the build or review still counts and is
  marked.

## Model versions

An **alias** such as Opus means whichever version is current. The **answering version** is the
one that did the work. A review belongs to its answering version, and only the newest version
speaks for the alias. A review with an unknown version still counts unless it predates that
version.

## How questions use evidence

A question selects an experiment, cases, setups and a panel. It can draw on
many runs. Several questions can use the same run, including different subsets
of its trials. Each current selector names **one experiment**. An **area**
groups related questions; sharing an area does not pool their evidence.

| Part of a question | What it decides |
| --- | --- |
| Selection and eligibility | Which work matches, which judges count and which are required, and whether the records still match the applicable inputs and grading rules. |
| Comparison | Which observations belong together. Each side or group is an **arm**, such as high effort for a particular model. |
| Measure | How to summarize observations, such as the share of eligible votes for one reviewer. |
| Decision rule | Which measures decide the answer, what coverage is sufficient and which findings can block a win. |

The **conclusion** is the result of applying that rule to the evidence available
now. The same evidence and rule reproduce it without asking another judge.

**Eligible** means a record can count for this question. **Sufficient** means
the combined evidence meets the question's requirements. A question can have
eligible grades and still say **Too early**. A missing vote is neither a tie
nor a loss. A vote is missing only when a required judge hasn't given it.
A provisional lean is distinct from a settled answer.

For the best-model question, a reviewer must meet the rule against every rival.
A strong showing against one rival can coexist with a tie against another.
A judge's report of a meaningful or critical false alarm can block a win in
that matchup even when the vote share clears the threshold. The explanation
identifies unmet conditions and points back to the work.

Judges vote on every reviewer's work, including work from their own **model
family**, and those votes count like any other. Audits compare how each judge
scores its own family with others, so a bias can be seen and weighed.

Supporting assessments help investigate a decision. Comparing a ranking with
an existing vote adds no new vote or independent case.

Agreement on the same reviews adds no independent cases. A judge can be
consistent and still be wrong. An audit examines the reliability of these answers. Reference checks use
examples with verified labels to assess judges. They do not add ordinary
review trials to a question.

## When the question changes

Start with the work already saved:

1. **Recalculate** when existing observations contain what the question needs,
   such as elapsed time for each setup.
2. **Regrade** when the work is available but an assessment is missing, such
   as a judgment about whether a review explains how to reproduce a bug.
   A changed rubric can affect which previous votes count.
3. **Rerun** when the conditions change or the necessary work was never
   captured. Regrading a review cannot reveal what a different reviewer
   would have written.

For implementation boundaries see [Architecture](ARCHITECTURE.md).
For commands and record formats see [First comparison](seed/README.md)
and [Input formats](seed/FORMATS.md).
