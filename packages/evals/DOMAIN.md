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
about work. A grade is an assessment of particular work. Keep the distinction
when interpreting a report:

- **Available, advertised, loaded and followed** are different claims about a
  skill. A successful load proves access to the instructions. Look at the
  resulting work to judge whether the agent followed them.
- **Checks** test explicit conditions. An **answer key** describes expected
  findings or a clean case. A supported extra finding can be valid even if
  the key omits it.
- A **rubric** tells a judge how to assess an output. A **panel** selects the
  judges. A **draw** is one judgment opportunity for a judge. Repeated draws
  on the same review leave the number of independent cases unchanged.
- An **ordinary grade** assesses an output. One blinded request can grade
  several outputs. A **pair vote** compares two matched outputs, possibly
  from different runs. It can express a tie. Two standalone scores cannot
  substitute for a vote on the pair.
- **Cost and time** belong to the work that incurred them. Separate doing the
  task from judging it. A failed attempt can consume resources without adding
  a usable observation. An unknown price stays unknown.

## How questions use evidence

A question selects an experiment, cases, setups and a panel. It can draw on
many runs. Several questions can use the same run, including different subsets
of its trials. Each current selector names **one experiment**. An **area**
groups related questions; sharing an area does not pool their evidence.

| Part of a question | What it decides |
| --- | --- |
| Selection and eligibility | Which work matches, which judges count, and whether the records still match the applicable inputs and grading rules. |
| Comparison | Which observations belong together. Each side or group is an **arm**, such as high effort for a particular model. |
| Measure | What to calculate and over which observations, such as defect recall or cost per trial. |
| Decision rule | How much coverage is required and what result would justify an answer. |

**Eligible** means a record can count for this question. **Sufficient** means
the combined evidence meets the question's requirements. A question can have
eligible grades and still say **Too early**. A missing vote is neither a tie
nor a loss. A provisional lean is distinct from a settled answer.

An audit examines the reliability of these answers. Reference checks use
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
