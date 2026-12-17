# Backend testing — invariants

**Prescriptive** — apply these, don't just read them. Language-neutral and deliberately narrow, on the same
admission rule as `core.md`. Tiers, names, tools and fixtures stay in the stack's
`conventions/backend/testing.md`.

⚠ **The stack's `.agent-kit/common/conventions/backend/` wins where they differ** — this file states the
rule, that one states how this stack expresses it. Stack doc **silent** ≠ rule void. This file is edited
upstream in the kit, never in a project; admitting a rule → `reference/adding-backend-rules.md`.

## What to test

- **A test asserts behaviour or a contract.** Can't say in one sentence what it proves? Don't write it.
- **Use realistic inputs** — a value chosen only to reach a branch proves nothing about it.
- **Don't write**: a round-trip through a data holder; a test that only asserts a collaborator was called,
  unless the call is the subject; trivial delegation (assert the outcome, not the wiring); one copy per
  variant (parameterize it).
- **Do write**: anything that defaults, derives or validates during construction; business rules —
  uniqueness, state transitions, validation; every contract a consumer relies on.
- **A bug fix starts with its regression test**, asserting the bug, at the layer where it manifested.
- **A higher-level test never replaces a lower one** — a change touching several layers gets a test at each.

## Where tests live

**In the module that owns the behaviour.** A consumer or wiring module tests only what it adds; a test that
would pass without the wiring belongs in the owner.

## Isolation and cost

- **A test never depends on another test's leftovers** — it sets up what it needs and restores shared
  state it changed.
- **Retire a skip gate when its reason is gone** — a skipped test reads as coverage. Re-check a gate when
  the mechanism it guards changes.
- **A test helper holds no tests.** Runners pick tests by name, so tests under a helper's name may never
  run; shared test cases are named as tests.
- **Varying config the code reads never costs another application boot**: the code reads it through an
  object a test can stub, and state built from it can be rebuilt.
