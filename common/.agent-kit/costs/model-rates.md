## Model rates — the cost card

**As of 2026-12-30** (Anthropic, OpenAI, Google, GitHub Copilot and Grok Build all verified that day).
Quote the card date with each estimate and recheck prices every week or two.

**On-demand — never `@import` this file.** `agent-dispatch.md` is Tier-0 and picks the *tier*; this file
prices it. A price table loaded in every session costs tokens in every conversation that never mentions
money.

This card is **published third-party pricing**, not personal, so it ships to every consumer beside the
tier table that consumes it. Any cost tool may price delivered work from it, but nothing here depends
on one being present — this file stands alone.

### Anthropic (Claude)

Source: `platform.claude.com/docs/en/about-claude/pricing` and `/docs/en/models/overview`.

| Model | Input $/MTok | Output $/MTok |
|---|---:|---:|
| Claude Fable 5.2 (`claude-fable-5-2`) | 8.00 | 40.00 |
| Claude Opus 5.6 (`claude-opus-5-6`) | 4.00 | 20.00 |
| Claude Sonnet 5.6 (`claude-sonnet-5-6`) | 2.00 | 10.00 |
| Claude Haiku 5.5 (`claude-haiku-5-5`) — prompt ≤ 100K | 0.10 | 0.50 |
| Claude Haiku 5.5 (`claude-haiku-5-5`) — prompt > 100K | 0.50 | 2.50 |
| Claude Opus 5.5 (`claude-opus-5-5`) — superseded | 4.00 | 20.00 |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) — superseded | 2.00 | 10.00 |
| Claude Fable 5.1 (`claude-fable-5-1`) — superseded | 10.00 | 50.00 |
| Claude Haiku 4.5 (`claude-haiku-4-5`) | 1.00 | 5.00 |
| Claude Opus 5 (`claude-opus-5`) — legacy | 5.00 | 25.00 |
| Claude Fable 5 (`claude-fable-5`) — legacy | 10.00 | 50.00 |
| Claude Sonnet 5 (`claude-sonnet-5`) — legacy | 2.00 | 10.00 |
| Claude Opus 4.8 (`claude-opus-4-8`) — legacy | 5.00 | 25.00 |
| Claude Opus 4.7 (`claude-opus-4-7`) — legacy | 5.00 | 25.00 |
| Claude Opus 4.6 (`claude-opus-4-6`) — legacy | 5.00 | 25.00 |
| Claude Opus 4.5 (`claude-opus-4-5`) — deprecated, retires 2027-01-22 | 5.00 | 25.00 |
| Claude Sonnet 4.6 (`claude-sonnet-4-6`) — legacy | 3.00 | 15.00 |

Keep the legacy rows: Claude Code re-runs a safety-flagged request on an older model (Opus 4.8, Opus 5,
Sonnet 5 and others), so they show up in the logs of sessions that never chose them.

Claude Code's aliases resolve today to `opus` → Opus 5.6, `sonnet` → Sonnet 5.6, `haiku` → Haiku 5.5
(Haiku 4.5 on Bedrock, Claude Platform on AWS, Google Cloud and Foundry), `fable` → Fable 5.2
(`code.claude.com/docs/en/model-config`).

Fable 5.2 is Anthropic's top model, at twice Opus's price. Anthropic's guidance is to use it only when Opus
at a higher effort still falls short: on its SWE-bench Pro subset, Opus 5.5 at `xhigh` matched Fable 5.2 at
`high` for a little over half the cost per solved task
(`platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence`).

Fast mode: Fable 5.2 bills at 16.00 / 80.00, Opus 5.6 and Opus 5.5 at 8.00 / 40.00, Opus 5 at 10.00 / 50.00
(research preview) — select from `usage.speed == "fast"`, not from settings.

No long-context premium on Claude 4.6+ except **Haiku 5.5**: a prompt over 100K tokens (input + cache
writes + cache reads) bills the whole call at its second row, cache tiers included. Session logs are
summed per model, so pick the tier from the row's mean prompt per call and say so; one call apiece is
exact. Everything else bills the full 1M window flat (contrast OpenAI's 272K cliff below).

Batch (50% off) and Priority Tier don't apply to an interactive agent.

### OpenAI (Codex)

[OpenAI API pricing](https://developers.openai.com/api/docs/pricing) at Standard speed, in USD per
million tokens. Use the Short rates below for up to 272,000 input tokens, including cached input.

| Model | Input $/MTok | Cached input $/MTok | Output $/MTok |
|---|---:|---:|---:|
| `gpt-6.3-astra` | 8.00 | 0.40 | 40.00 |
| `gpt-6.2-astra` | 8.00 | 0.40 | 40.00 |
| `gpt-6-astra` | 10.00 | 1.00 | 50.00 |
| `gpt-6.2-sol` | 2.00 | 0.10 | 10.00 |
| `gpt-6.1-sol` | 2.00 | 0.10 | 10.00 |
| `gpt-6-sol` | 2.00 | 0.20 | 10.00 |
| `gpt-6.1-terra` | 1.00 | 0.05 | 5.00 |
| `gpt-6-luna` | 0.10 | 0.01 | 0.50 |
| `gpt-5.6-sol` | 5.00 | 0.50 | 30.00 |
| `gpt-5.6-terra` | 2.00 | 0.20 | 12.00 |
| `gpt-5.6-luna` | 0.20 | 0.02 | 1.20 |
| `gpt-5.5` — retired from Codex under ChatGPT sign-in 2026-10-14; the API still prices it | 5.00 | 0.50 | 30.00 |
| `gpt-5.4` — retired from Codex under ChatGPT sign-in 2026-08-31 | 2.50 | 0.25 | 15.00 |
| `gpt-5.4-mini` — retired from Codex under ChatGPT sign-in 2026-08-31 | 0.75 | 0.075 | 4.50 |
| `gpt-5.3-codex` — deprecated; API shutdown 2027-04-01 | 1.75 | 0.175 | 14.00 |
| `gpt-5.2` — deprecated in Codex under ChatGPT sign-in | 1.75 | 0.175 | 14.00 |

Codex's tiers are Astra (flagship) › Sol (everyday) › Terra (fast) › Luna (most efficient). Codex CLI
offers `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6-sol`,
`gpt-6.1-terra` (CLI ≥ 0.159.0), `gpt-6-luna` and `gpt-5.6-luna` (`codex debug models`, CLI 0.180.0).

Under ChatGPT sign-in, `gpt-5.6-sol` and `-terra` left the picker on 2026-12-02 and threads switch to
`gpt-6.2-sol` / `gpt-6.1-terra` from 2026-12-23. `gpt-reserve` in a Codex model
list is a plan's fallback allowance, not a priced model.

⚠ **Tier remap trap.** Tier names are stable across 6.x releases, but mapping by name across families is
the trap: `gpt-5.6-sol` was that family's flagship, so a rename to a 6.x Sol demotes it. In
`agent-dispatch.md`'s Step 2 tier table: architectural/opus row → `gpt-6.3-astra`; sonnet rows →
`gpt-6.2-sol`; haiku rows → `gpt-6-luna`.

**Long context.** For GPT-6.x, 5.6, 5.5 and 5.4 (not mini) API requests above 272,000 input tokens, double the input,
cached input and cache-write rates and multiply output by 1.5 for the entire request. For example,
`gpt-6.3-astra` then costs $16 input, $0.80 cached input and $60 output per million tokens.
Check the threshold per request, including cache hits.

**Fast mode.** Fast doubles the Standard rate on the API (GPT-6.x and GPT-5.6) and in purchased credits (GPT-6.x).
Against a plan's included usage it draws 2× on `gpt-6.3-astra` and the 6.2 models, 2.5× on the older 6.x ones.

**Codex credits.** At Standard speed, use [Codex token rates](https://developers.openai.com/codex/pricing#token-rates)
for credit-based plans. Each column is credits per million tokens. Count cache writes as ordinary input
when billing in credits. For API keys, use the USD table and the [cache multipliers](#cache-multipliers).

| Model | Input | Cached input | Output |
|---|---:|---:|---:|
| `gpt-6.3-astra`, `gpt-6.2-astra` | 200 | 10 | 1,000 |
| `gpt-6-astra` | 250 | 25 | 1,250 |
| `gpt-6.2-sol`, `gpt-6.1-sol` | 50 | 2.5 | 250 |
| `gpt-6-sol` | 50 | 5 | 250 |
| `gpt-6.1-terra` | 25 | 1.25 | 125 |
| `gpt-6-luna` | 2.5 | 0.25 | 12.5 |
| `gpt-5.6-sol` | 125 | 12.5 | 750 |
| `gpt-5.6-terra` | 50 | 5 | 300 |
| `gpt-5.6-luna` | 5 | 0.5 | 30 |

⚠ Codex's flagship still costs **more** on output: `gpt-6.3-astra` 40.00 vs Opus 5.6 20.00. Mid-tier is
parity: `gpt-6.2-sol` 10.00 vs Sonnet 5.6 10.00. Dispatching to Codex is a diversity or throughput decision,
not a guaranteed saving.

### Google (Antigravity)

Antigravity bills by **plan quota**, not per token (`antigravity.google/pricing`): Free $0 (weekly quota;
Gemini Helium and Hydrogen), Google AI Pro $19.99/mo (quota refreshed every 5 hours plus weekly limits;
adds Gemini Neon, Carbon, Orchestrator, and Claude Sonnet 5.5 / Opus 5.5), Google AI Ultra from $99.99/mo
(highest quota). Pro and Ultra buy paid credit overages.

The tier names an agent file uses (`flash_lite`, `flash`, `pro`) are not documented by model. Observed in
`agy` 1.6.6 on 2026-12-30, under a personal sign-in: `flash_lite` ran as Gemini 3.5 Flash-Lite, `flash` as
Gemini 4 Hydrogen at `high`, and `pro` as Gemini Helium at `xhigh`. Hydrogen and Helium share a price, so
`flash` and `pro` differ in cost only by the tokens they use. Another sign-in can resolve them differently.

Gemini API rates to price them with (`aistudio.google.com/docs/pricing`, $/MTok input / cached / output):

| Model | Input | Cached | Output |
|---|---:|---:|---:|
| Gemini Helium (`pro`) | 1.50 | 0.075 | 7.50 |
| Gemini 4 Hydrogen (`flash`) | 1.50 | 0.075 | 7.50 |
| Gemini 3.5 Flash-Lite (`flash_lite`) | 0.30 | 0.03 | 2.50 |
| Gemini Neon (reference) | 3.00 | 0.15 | 15.00 |
| Gemini Carbon (reference) | 4.00 | 0.20 | 20.00 |

⚠ From 2027-01-12, cache writes on Gemini 4 models bill at 1.25× input, with a 5-minute minimum TTL.
Until then they carry no surcharge. Google does not say whether Helium counts as one; assume it does.

### Cache multipliers

Read — varies by model:

| Provider | Model(s) | Cache read |
|---|---|---:|
| Anthropic | Fable 5.2, Fable 5.1 | 0.025× |
| Anthropic | Opus 5.6, Opus 5.5, Sonnet 5.6, Sonnet 5.5 | 0.05× |
| Anthropic | every other Claude model (Haiku 5.5, Haiku 4.5, Opus 5 and earlier, Fable 5, Sonnet 5 and earlier) | 0.1× |
| OpenAI | `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra` | 0.05× |
| OpenAI | the other Codex models | 0.1× |
| Google | Gemini 4 models and Gemini Helium | 0.05× |
| Google | Gemini 3.5 Flash-Lite | 0.1× |

Write:

| Provider | TTL | Multiplier |
|---|---|---:|
| Anthropic | 5-minute | 1.25× |
| Anthropic | 1-hour | 2.0× |
| OpenAI API, GPT-5.6 and later | 30-minute (default retention) | 1.25× |
| OpenAI API, GPT-5.6 and later | `"12h"` option | 2.5× |
| OpenAI API, GPT-5.5 and earlier, or Codex credits on any model | — | no write charge |
| Google, Gemini 4 models | 5-minute | none until 2027-01-12, then 1.25× |

⚠ Cache read is **not** a universal 0.1×, on any provider. Take the read multiplier from the table per
model, not as a constant.

Anthropic reports the TTL split under `usage.cache_creation` (`ephemeral_5m_input_tokens` /
`ephemeral_1h_input_tokens`) — price them separately; assuming one TTL misprices by up to 60%.

**TTL is not a flat 1h, even on Claude.** Main conversation: 1h on a Claude subscription within plan
usage, 5m on API key / usage credits / cloud providers. **Subagents, workflows, forks, and compaction
cache at 5m by default**, regardless of billing — this kit's loop is subagent-heavy, so most of its
traffic is 5m, not 1h. Configurable via `promptCacheTtl` / `CLAUDE_CODE_PROMPT_CACHE_TTL` (main
conversation) and `subagentPromptCacheTtl` / `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` (everything else),
Claude Code ≥ v2.1.242; `ENABLE_PROMPT_CACHING_1H=1` makes 1h the default but ranks below the per-bucket
settings above, which still override it — only `FORCE_PROMPT_CACHING_5M=1` truly forces a TTL, winning
over everything else. A hit refreshes the TTL free, measured from request start; on expiry the next
request rewrites the prefix at write price. Measured on this kit's own feature work: every subagent cache
write was 5m — the 16 apparent 1h writes inside fork transcripts are duplicated main-session records
(same `message.id` + `requestId`, 16 of 16), not a genuine fork write; every plain orchestrator write was
1h.

**OpenAI caching is automatic** (`developers.openai.com/api/docs/guides/prompt-caching`). GPT-5.6+: minimum
1,024 visible input tokens, and `prompt_cache_options.ttl` is `"30m"` (default) or `"12h"`. GPT-5.5 and
earlier: `in_memory` (~5–10 min, up to 1h) or `24h`, with no write charge.

### GitHub Copilot and Grok Build (Cursor)

Both bill third-party models at the model's published rate, with one exception found: Copilot lists
`gpt-5.6-sol` at 4.00 / 0.40 / 20.00, under OpenAI's API price. Grok Build adds a token rate on
Teams/Enterprise (below). Grok Build also publishes rates for its own models.

**Copilot** is token-metered in "GitHub AI Credits" (1 credit = $0.01). Overage is $0.01/credit; credits reset on the 1st (UTC) and do not roll over. Plans: Free
(allowance unstated), Pro $10/mo (1,500 credits), Pro+ $39/mo (7,000), Max $100/mo
(20,000), Business $19/seat/mo (1,900), Enterprise $39/seat/mo (3,900). Cache writes bill at 1.25× input for
Anthropic and GPT-5.6+ models; auto model selection takes 10% off model cost on paid plans. A legacy
request-counted track still exists for some annual plans.

**Grok Build** is the Cursor app's new name (`grok.com/pricing`,
`docs.grok.com/build/agents-window/models-and-pricing`). Plans: Free; Plus $8/mo; Premium $30 (4× Plus
usage); Super $100 (15×); Ultra $200 (50×). Third-party models run on Premium and up, at their API list
price from prepaid credit. Legacy Pro / Pro+ / Ultra continue for existing customers; their pool sizes are
not published. Teams/Enterprise add the **Grok Build Token Rate**, $0.25/MTok on eligible third-party
tokens, BYOK included; exempt are included models and models whose cache read is under $0.10/MTok. It
publishes first-party rates (input / cache read / output): Grok 4.7 2.00 / 0.50 / 6.00 (4.00 / 1.00 / 12.00
with the 500K context); Composer 2.5 0.50 / 0.20 / 2.50.

Both fit the `Computing a cost` formula below; the plan pool is a prepaid layer on top — zero marginal
cost to the user until it's exhausted, not a separate rate.

⚠ Neither says which cache TTL a write bills beyond a single write rate — treat the 5-minute-equivalent
(1.25×) as a modelling assumption, not a confirmed TTL.

### Computing a cost

```
cost = input×R + cache_write_short×R×1.25 + cache_write_long×R×M_write + cache_read×R×M_read + output×R_out
```

Count each input token once as uncached input, a cache write or a cache read. Use the model's
`M_read` from the cache table and choose the write terms by provider:

- Anthropic uses 5m and 1h writes with `M_write = 2.0`.
- OpenAI API GPT-5.6+ uses 30m and 12h writes with `M_write = 2.5`.
- Gemini 4 models have no write charge until 2027-01-12, then use the 1.25× short term.
- For earlier GPT models and Codex credit billing, include writes in ordinary input and zero both write terms.

There is **no cost field in the session logs** — `~/.claude/projects/*.jsonl` carries token counts only.
Dollars are always computed from this card.

### Effort → cost (measured, not assumed)

Anthropic shares these effort sweeps as **internal, directional** figures, not a formal spec — treat them
as estimates. The multiplier is **workload- and model-dependent** — use the row that matches the task,
relative to `high`:

| Workload (model, benchmark) | `low` | `medium` | `high` | `xhigh` |
|---|---:|---:|---:|---:|
| **Long-horizon coding** ← the kit's case (Opus 5.5, SWE-bench Pro) | 0.38× (−8 pts) | 0.72× (−2.5 pts) | 1.00× | 2.6× (+1.4 pts, one run) |
| Research / knowledge work (Fable 5.2, DeepResearch Bench II) | 0.31× (−3.2 pts) | 0.45× (−2.7 pts) | 1.00× | — |

Source: `platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence`, re-checked
2026-12-30. Anthropic has not published sweeps for Opus 5.6.

**Claude Code's default effort is model-dependent, not a flat `xhigh`**
(`code.claude.com/docs/en/model-config`): `medium` on Fable 5.2, Opus 5.5 and later, Sonnet 5.5 and later,
and Haiku 5.5; `xhigh` on Opus 4.7; `high` on the others. A corpus of real sessions is a *mix* of these,
not a clean `xhigh` (or `high`) baseline — anchor the model before comparing.

**Cheap-first with re-run on failure** is the strongest lever here, and it needs a failure signal the
kit already has (the per-phase review gate + tests, mandatory in
`.agent-kit/common/process/planning/execution-loop.md`). Measured on Opus 5.5 coding tasks: everything at
`low` with failures re-run at `high` reached **~97% pass for ~$0.17/task**, against **95.3% for ~$0.29**
running everything at `high` — a higher pass rate for less money, *including* the wasted cheap attempts.
Starting at `medium`: ~97% for ~$0.24. Price in the doubled wall-clock on failures. Same source,
re-checked 2026-12-30.

### Where the money actually goes

On a measured month of real agent work: **cache traffic was 92% of the bill** (read 60.6%, write 31.6%),
output 7.3%, raw input ~0%. Cost tracks *context volume × turns*, not code produced — an estimate built
on lines written measures the 7% and misses the 92%. Caching is not the waste: those reads would bill
~10× uncached. It is simply where cost lives.

**Orchestrator economics, Opus 5.5 vs Opus 5** (projection from one measured feature, not the month
above): Opus 5.5 reads cache at half Opus 5's multiplier (0.05× vs 0.1×) at a lower base price too. That
feature's deduplicated orchestrator traffic — 1h-write 361,156, read 52,516,248, output 163,347 tokens —
priced out to **~$17** at Opus 5.5 against **~$34** at Opus 5.
