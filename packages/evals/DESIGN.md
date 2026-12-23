---
name: Office Evals
description: A phone-first report for tracing answers back to the work that supports them.
typography:
  question:
    fontSize: 22px
    fontWeight: 650
    lineHeight: 30px
  section:
    fontSize: 17px
    fontWeight: 620
    lineHeight: 23px
  prose:
    fontSize: 14px
    fontWeight: 450
    lineHeight: 19px
  chip:
    fontSize: 13px
    fontWeight: 550
    lineHeight: 18px
  code:
    fontSize: 13px
    fontWeight: 450
    lineHeight: 19px
rounded:
  chip: 5px
spacing:
  section-before: 19px
  section-after: 8px
  chip-inline: 6px
  chip-block: 3px
components:
  tab:
    height: 44px
  chip:
    typography: "{typography.chip}"
    rounded: "{rounded.chip}"
---

# Design System: Office Evals

## Overview

**Answer first, evidence one tap at a time.** Someone checking a phone should
be able to see what we know, how confident we are and what's missing. Someone
investigating a surprising result should be able to follow it to the actual
work and the judge's reasoning.

**Visual first.** Use alignment, type weight, colour, icons and familiar
components to show relationships and status. Keep only the words needed to
interpret them. For example, “2 grades on 1 review” explains more than
“2 observations.”

**Use whitespace to group.** Keep related labels and values close. Leave
more space between groups. Try spacing before adding a heading, divider or
card. Empty space can make the next comparison easier to scan.

**Reveal detail progressively.** Show the answer and its main limitation at
a glance. A coverage row might read “1 of 16 graded · 1 case”. Expand it
to see the minimum cases, repetitions and remaining work. Give each detail
one home so opening it adds information instead of repeating the summary.

Use [Domain](DOMAIN.md) for terminology, [Architecture](ARCHITECTURE.md) for
where results come from and the [viewer guide](web/README.md) for screen
behaviour and verification steps.

## Colors

Use the OpenCode theme in Rune. Resolve roles through `oc::kit(dark).c`
in each appearance. Resolve surfaces, borders and text together.
Model marks use a separate
identity palette in [identity.rs](web/src/identity.rs): teal for GPT,
terracotta for Claude, blue for GLM, and neutral ink for unknown families.
Keep status independent of family. Use the pinned Rune provider marks.
Leave ambiguous codenames neutral when the model ID is missing.

| Meaning | Visual treatment |
| --- | --- |
| Selected section | Stronger label and a 2 px brand underline |
| Too early, pending | Amber hourglass and status text |
| Provisional lean | Bold neutral text, including when one side leads |
| Passed, verified, applied | Green check and label |
| Scheduled | Blue clock with the trigger |
| Overstated evidence | Amber triangle with the warning |
| Failed, rejected, missed | Red cross and a specific outcome |
| Proven problem | Red circled check and label |

Match colour with a shape, word or pattern. In a vote chart, blue identifies
the left choice regardless of which side wins. In a question, reserve green
for a test that passed. Completed work and high coverage alone say nothing
about quality.

## Typography

Use Rune's default proportional face for reading and its monospace face for
code. The sizes above describe the shared [labels](web/src/lib.rs),
[question detail](web/src/questions.rs), [chips](web/src/audits.rs) and
[review code blocks](web/src/review.rs). Shared labels round line height
to 1.35 times the type size. Code blocks use an explicit 19 px line height.

- Let long questions and explanations wrap. Keep headings short and identify
  the subject before the metric.
- Keep **model · effort** together. Show compact effort next to the name:
  L, M, H, XH, Max or ? for unspecified. Preserve other effort names.
  Tap for the full label and ID when supplied. Include the setup when the
  same model and effort appear on both sides. Use the same effort abbreviations
  in Models column headers, with full names on tap and for assistive technology.
  Preserve server-written headlines when the model is supplied only in prose.
- When one model directs another, name both with their efforts: **Astra 6.3 M →
  Terra 6.1 XH**. Wrap the pair where it doesn't fit; never cut it to the first model.
  If two setups share every name and effort, add the setup ID to each.
- Preserve repository-relative citations, code punctuation and paragraph
  breaks. A reviewer should be able to find the cited line from the report.

## Layout

Start with one column at 320 px. Keep navigation above the scrolling content,
respect safe areas and preserve a clear way back. At wider sizes keep values
close to their labels.

1. **Answer:** question, status, lean if supported, and confidence once.
2. **Evidence:** comparable setups, observed values beside targets, and the
   sample behind each result. Separate work performed from work that counts.
3. **Details:** reveal the rule, missing coverage, individual judgments and
   source work on demand.

Use at most one table per screen. For two setups, try measures down the left
and setups across the top. Keep data cells on one line. If the table is
wider than the phone, pin row labels and scroll only the values. A stacked
header can separate model from effort. Make full labels available on tap.
See the [shared table](web/src/table.rs).

## Elevation & Depth

Use a flat page, spacing between sections, fine dividers between related rows
and a slight tonal change for grouped content. Reserve a tinted strip for
context that changes how the whole screen should be read, such as simulated
results. Keep that context visible on detail pages too.

## Shapes

The neutral chip uses a 5 px radius and 6 px horizontal, 3 px vertical
padding. Its tint mixes the page background with strong text at 5.5% in
light mode and 8% in dark mode. Use the neutral chip for kind and area.
The model pill pairs the
provider mark with a name and an inset effort label. Its ink uses OKLCH
lightness 0.42 on light surfaces and 0.84 on dark. Let a long name fade
inside a constrained row; keep its full value accessible. When the row
navigates, put identity details on the destination or use separate controls.
A chevron signals that a row opens. A status mark alone is not a control.

## Components

Reuse an existing component first. Add one when it replaces words or makes a
comparison quicker to see. It must work at 320 px in light and dark, carry its
meaning without colour, and have an accessible name. Compare it with the text
version in a screenshot before keeping it, then document it here once.

### Navigation and disclosures

Keep **Questions · Experiments · Models · Audits** in a consistent order.
The [header](web/src/lib.rs) uses 44 px tabs with 15 px labels, compacting
to 13 px on narrow screens. Indicate selection visually and programmatically.
Detail views use Back. Give interactive rows a clear accessible name, visible
focus and an action that works without hover.

### Comparisons

Use the same left-to-right order for labels, marks, price and time throughout
a comparison. The [vote bar](web/src/quality.rs) is 9 px high. Its individual
11 px marks repeat the same vocabulary:

| Left | Tie | Right |
| --- | --- | --- |
| Blue circle | Diagonal hatching | Ink square |

Show counts with the bar. For individual judges and small samples, show one
mark per observation. A tie is a recorded vote. Report invalid attempts
separately and never draw a missing vote as a tie.
Give each vote control an accessible name with the judge's full identity
and choice. Include the case, setup and repetition in the accessible name
of each run's review link.

Keep the pairwise explanation next to the vote bars. Name the side and
matchup when a judge reports a false alarm. Show the effect of clearing
reports only when the server supplies it. Keep missing votes, equal vote
totals and explicit ties distinct. Reuse the review and vote controls for
split preferences.

Keep **Supporting assessments** separate from the pairwise decision.
Use the same side marks across methods. Count agreement over matched
comparisons and show ties and missing work separately. Keep the judge,
draw, case and both review identities accessible. Preserve the anonymous
labels when revealing ranked tiers and the judge's reason. Show one
ranking's time and price together, without summing across pairs.

### Builds

A build question has one row per model: builds that passed the essential
checks, cost and time per build. The [result strip](web/src/marks.rs) shows
one 24 px tile per build with the check, cross, hourglass or ring from the
status marks. Tiles sit in the same place for every model and a gap separates
requests, so a request that fails everywhere stands out. The row speaks the
counts. Past six builds, the counts replace the strip.

- Show **Failed**, **Did not run** and **Unresolved** as different outcomes.
  A missing or unreadable value is a dash or a ring, never zero or a failure.
- Flag **Different model**, **Mixed models** and **Model unknown** before a
  tap. Put the models that answered, helper models and how the run ended in
  **Run details**.
- When a patch names the checks, show those lines above them and mark each pass
  **not counted**.
- List an older version's builds under **Older versions · not counted**, even
  when they passed.
- Read a patch one file at a time. Wrap code to the screen, with the line
  number and a plus or minus beside the tint. Label a quoted line **Quoted**.

When reviews or votes stopped counting because a model moved to a new version,
show one closed line. Say **version not recorded** only inside the detail of
that review or vote.

### Score profile

The [profile](web/src/profile.rs) compares subjects over several measures when
more than one judge scored them. Measures run down the side, subjects across
the top. Any number of either works. When columns get tight, each name moves above
its row. When scores or headings still don't fit, names stay pinned and the columns
swipe sideways, headings included. Half a column shows at the edge, with a count of
setups above. Never shrink or cut a score. Use it wherever judges score the same work.

| Mark | Meaning |
| --- | --- |
| Number in a filled bar | One judge's score, filled to its height |
| Outline around a cell | Judges differ by two or more on a build |
| Empty box with **?** | The judge couldn't tell |
| Dash without a box | No score yet |
| Dot in a corner | A score lowered for an unproven problem, never averaged |
| Number without a bar | Only such scores; a dash if they differ |
| Line under a column heading | That judge shares the model's family |

- Keep each judge in one place in every cell and on every page, in the order
  the server gives. The key names the places and lists only marks that appear.
- **Would merge** keeps the same places: a check for picked, an empty tile for not
  picked, a count once there are several sessions and a dash for no review.
- Say **1 review failed** when a session failed. **Not judged yet** means none ran.
  **Judging now** marks a session that is running for the question on the page.
- On a build page, fold reviews by judges no longer asked under **Former
  judges · not counted**.
- Use one hue. Height and number carry the score, so nothing reads as a pass
  or a failure.
- Never add or average across measures or judges, and never rank subjects.
- Tap a measure for each judge's score, reason and quoted code. Show the
  scale and its anchors there.
- Mark a reported problem **Proven**, **Not reproduced** or **Unproven**.
  The profile counts proven ones only. Who it affects, how often, the cost and
  the rerun are on tap.

### Coverage, cost and uncertainty

- In **All-run audit**, keep response validity, development checks and peer
  agreement separate. Pair each check with its draw count and make repeat
  sampling explicit. Distinguish a confirmed catch in prose, an unresolved
  draw and a miss. Show unavailable checks in the collapsed row.
- Name the selected setups and give distinct cases and repetitions separately.
  Extra repetitions on one case cannot replace another case.
- Pair a coverage bar with a counted unit and the actual case count. Cap
  progress at the minimum; never cap represented or complete case counts.
  Tap the bar for the minimum and gaps. Keep these out of the rule disclosure.
- Use setup headers once across score, time and cost. Share a single key
  for missing prices and keep each measure's sample and definition one
  drill-down away.
- Distinguish the next increment from everything still needed to settle.
  Show a target's own sample when other targets use different evidence.
  Omit a repeated grade total directly below an identical grade count.
- Separate workflow and judging cost and time. Label estimates, partial
  prices and their denominators. Explain symbols locally: `—` unavailable,
  `0` measured zero. What a price leaves out or assumes opens from the line that
  explains it. A scripted run can incur no charge and have no known price.
- Show only the blue arc and score out of 100 for confidence. Give the control
  an accessible name including “Confidence” and its score. Tapping it
  explains the index in the shared detail strip. Keep this action separate
  from opening a question, comparison or model.
- Use one compact line for case counts and another for setups and work.
  Pair completed trials with the planned total; cells count distinct
  case and setup combinations. Use a clock beside dates and durations.
- Render the server's result and confidence. A visual component must never
  infer a winner from bar length or promote a lean to a settled answer.

### Following the work

On a run, **Used by** shows which questions select its work and how much each
counts. Keep up to two links visible; use a disclosure with the count for
longer lists. A question can select only part of the run. Distinguish a single
review from the full batch. Label historical grades excluded from current
scores. Keep private calibration details out of all drill-downs.

For activity, identify the role, action and outcome in words. Use motion only
to clarify a real change of state. The same status, blocker and completion
must remain understandable with motion disabled.

## Do's and Don'ts

### Do

- **Do** start a new comparison by asking what the reader needs to decide.
  A new role or skill may need a different grouping.
- **Do** inspect 320 px and 375 px in light and dark. Follow an answer to
  its source and back. Try long names, ties, missing prices, incomplete
  evidence and a simulated result.
- **Do** update this guide with changes to shared visual rules. Check the
  rendered Rune screen alongside the implementation.

### Don't

- **Don't** add a column for every new dimension or shrink text to fit it.
- **Don't** make users open a tooltip to discover that evidence is missing,
  simulated or excluded.
- **Don't** let animation, colour or an unexplained icon carry a conclusion.
