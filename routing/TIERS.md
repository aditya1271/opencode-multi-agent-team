# Model tiers

Generated from `tiers.json` (single source of truth). Prices are EUR per 1M input/output tokens.
Existing SDC gateway prices are retained in EUR. GitHub Copilot official default-tier USD list prices
are converted at the ECB reference rate for 2026-12-03 (1 EUR = 1.0827 USD). Tier ordering uses input price.
Sources: [GitHub Copilot models and pricing](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing); [ECB USD reference rate](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/eurofxref-graph-usd.en.html).

## Tier: high

Roles: architect, principal, auditor

| # | model | provider | price EUR input/output | reason |
|---|---|---|---|---|
| 1 | `github-copilot/gpt-6-sol` | github-copilot | 1.84723/9.23617 | "sol" top GPT-6 variant; high. |
| 2 | `github-copilot/gpt-6.1-sol` | github-copilot | 1.84723/9.23617 | GPT-6.1 sol, same model as fuse gpt-6.1-sol; high. |
| 3 | `github-copilot/gpt-6.2-sol` | github-copilot | 1.84723/9.23617 | Newer "sol" top GPT variant; high. |
| 4 | `fuse-gpt-6-1-sol/gpt-6.1-sol` | fuse | 2/10 | GPT-6.1 "sol" is the top GPT-6.1 variant; list price 2.00/10.00 is in the frontier band; used for architecture-grade reasoning. |
| 5 | `siemens/claude-opus-5-5` | siemens | 3.48/17.4 | Opus-class top Claude; list 3.48/17.40; strongest reasoning available. |
| 6 | `github-copilot/claude-opus-5.5` | github-copilot | 3.69447/18.4723 | Opus-class top Claude (same model as siemens opus-5-5); high. |
| 7 | `github-copilot/gpt-5.6-sol` | github-copilot | 3.69447/18.4723 | "sol" top GPT-5.6 variant; high. |
| 8 | `siemens/claude-opus-4-8` | siemens | 4.35/21.75 | Opus-class; list 4.35/21.75 (priced above Opus 5.5 but older); high. |
| 9 | `fuse-gemini-3-1-pro-preview/gemini-3.1-pro-preview` | fuse | unknown | Gemini "pro" is Google's large reasoning-class model; no list price, placed high on family/size (pro, not flash). |
| 10 | `fuse-gpt-5-4/gpt-5.4` | fuse | unknown | GPT-5.4 is a full-size GPT flagship of the previous generation; no list price; strong enough for planning/audit, placed high on family. |
| 11 | `siemens/claude-opus-4-5@20251101` | siemens | unknown | Opus-class model (dated snapshot); no list price; high on family. |
| 12 | `siemens/claude-opus-4-6` | siemens | unknown | Opus-class model; no list price; high on family. |
| 13 | `siemens/claude-opus-4-7` | siemens | unknown | Opus-class model; no list price; high on family. |

## Tier: mid

Roles: orchestrator, manager, sentinel, lead, developer, reviewer, critic, challenger

| # | model | provider | price EUR input/output | reason |
|---|---|---|---|---|
| 1 | `github-copilot/gpt-6-luna` | github-copilot | 0.092362/0.461808 | User-approved lowest-cost mid-tier candidate; its lightweight category is accepted for mid-tier work. |
| 2 | `github-copilot/gpt-5.6-luna` | github-copilot | 0.184723/1.10834 | "luna" is mid-size GPT tier (see fuse gpt-5.6-luna); mid. |
| 3 | `github-copilot/mai-code-2` | github-copilot | 0.461808/2.30904 | MAI code model (non-flash); coding-focused; mid. |
| 4 | `fuse-gpt-5-6-luna/gpt-5.6-luna` | fuse | 0.9/5.4 | "luna" is the mid-size GPT tier (list price 0.90/5.40, between nano and sol). |
| 5 | `github-copilot/gpt-6.1-terra` | github-copilot | 0.923617/4.61808 | "terra" variant, assumed between luna and sol; mid. |
| 6 | `github-copilot/gemini-4-hydrogen` | github-copilot | 1.38542/6.92713 | Gemini 4 codename variant; size/strength undocumented; conservatively mid. |
| 7 | `github-copilot/gpt-5.3-codex` | github-copilot | 1.61633/12.9306 | Codex-tuned GPT-5.3: strong coder, not top-tier planner; mid. |
| 8 | `siemens/claude-sonnet-5-5` | siemens | 1.74/8.7 | Sonnet-class newest; list 1.74/8.70; mid (top of mid). |
| 9 | `github-copilot/claude-sonnet-5` | github-copilot | 1.84723/9.23617 | Sonnet-class; mid. |
| 10 | `github-copilot/claude-sonnet-5.5` | github-copilot | 1.84723/9.23617 | Sonnet-class newest; mid. |
| 11 | `github-copilot/grok-4.6` | github-copilot | 1.84723/5.5417 | Grok 4.x general model; capable but unproven for agent loops here; mid. |
| 12 | `github-copilot/grok-4.7` | github-copilot | 1.84723/5.5417 | Grok 4.x general model; capable but unproven for agent loops here; mid. |
| 13 | `fuse-claude-sonnet-5/claude-sonnet-5` | fuse | 2.61/13.05 | Sonnet-class: strong general coding/review model, below Opus; list price 2.61/13.05. |
| 14 | `siemens/claude-sonnet-5` | siemens | 2.61/13.05 | Sonnet-class; list 2.61/13.05; mid. |
| 15 | `github-copilot/gemini-4-neon` | github-copilot | 2.77085/13.8543 | Gemini 4 codename variant; size/strength undocumented; conservatively mid. |
| 16 | `github-copilot/gemini-4-argon` | github-copilot | 3.69447/18.4723 | Gemini 4 codename variant; size/strength undocumented; conservatively mid. |
| 17 | `github-copilot/gemini-4-carbon` | github-copilot | 3.69447/18.4723 | Gemini 4 codename variant; size/strength undocumented; conservatively mid. |
| 18 | `github-copilot/gpt-6.2-astra` | github-copilot | 7.38894/36.9447 | GPT-6 "astra" variant; unknown size; conservatively mid. |
| 19 | `github-copilot/gpt-6-astra` | github-copilot | 9.23617/46.1808 | GPT-6 "astra" variant; unknown size; conservatively mid. |
| 20 | `fuse-claude-sonnet-4-6/claude-sonnet-4-6` | fuse | unknown | Sonnet-class model, one generation older than Sonnet 5; no list price; solid mid. |
| 21 | `fuse-deepseek-v4-pro/DeepSeek-V4-Pro` | fuse | unknown | Large open-weights "pro" model, strong coding, but less proven in tool-using agent loops than Sonnet-class; mid. |
| 22 | `fuse-gemini-3-6-flash/gemini-3.6-flash` | fuse | unknown | Gemini flash (not lite): fast but capable, newer generation; no list price; mid. |
| 23 | `fuse-gpt-4-1/gpt-4.1` | fuse | unknown | GPT-4.1 is a capable full-size coding model but older than GPT-5; mid. |
| 24 | `fuse-gpt-4o/gpt-4o` | fuse | unknown | GPT-4o is a full-size but older generation; adequate for routine coding; mid. |
| 25 | `fuse-gpt-5-2-chat/gpt-5.2-chat` | fuse | unknown | GPT-5.2 chat-tuned variant; full-size, less agentic than flagship; mid. |
| 26 | `fuse-gpt-5-6-terra/gpt-5.6-terra` | fuse | unknown | "terra" GPT-5.6 variant; no list price; assumed between luna and sol, mid. |
| 27 | `fuse-gpt-oss-120b/gpt-oss-120b` | fuse | unknown | 120B open-weights reasoning model; adequate for mid-level tasks. |
| 28 | `fuse-kimi-k2-5/Kimi-K2.5` | fuse | unknown | Previous Kimi generation; capable agentic coder; mid. |
| 29 | `fuse-kimi-k2-6/Kimi-K2.6` | fuse | unknown | Large MoE agentic-coding model; capable but below frontier; mid. |
| 30 | `fuse-qwen-qwen3-32b-thinking/Qwen/Qwen3-32B-Thinking` | fuse | unknown | 32B with explicit thinking mode; reasoning boosted for its size; mid (lower edge). |
| 31 | `siemens/claude-sonnet-4-6` | siemens | unknown | Sonnet-class older generation; no list price; mid. |

## Tier: low

Roles: worker, intern

| # | model | provider | price EUR input/output | reason |
|---|---|---|---|---|
| 1 | `qwen4-rts07/qwen4` | qwen4-rts07 | 0/0 | Self-hosted Qwen4 35B-A3B (3B active); no per-token cost; low tier by user request. |
| 2 | `github-copilot/mai-code-2-flash` | github-copilot | 0.046181/0.230904 | "flash" small fast MAI code variant; low. |
| 3 | `siemens/claude-haiku-5-5` | siemens | 0.087/0.435 | Haiku-class small model; list 0.087/0.435 (up to 100k context); low. |
| 4 | `github-copilot/claude-haiku-5.5` | github-copilot | 0.092362/0.461808 | Haiku-class small model; low. |
| 5 | `fuse-gpt-6-luna/gpt-6-luna` | fuse | 0.1/0.5 | List price 0.10/0.50 puts it at the bottom price band; small model; low. |
| 6 | `github-copilot/mai-code-1.1-flash` | github-copilot | 0.184723/1.10834 | "flash" small fast MAI code variant; low. |
| 7 | `fuse-gemini-3-5-flash-lite/gemini-3.5-flash-lite` | fuse | 0.621/5.175 | Flash-lite is Google's smallest/cheapest tier; list price 0.621/5.175; low. |
| 8 | `github-copilot/gemini-3.8-flash` | github-copilot | 0.692713/3.46356 | Gemini flash tier; fast; low (conservative, copilot). |
| 9 | `siemens/claude-haiku-4-5` | siemens | 0.87/4.35 | Haiku-class small model; list 0.87/4.35; low. |
| 10 | `github-copilot/claude-haiku-4.5` | github-copilot | 0.923617/4.61808 | Haiku-class small model; low. |
| 11 | `fuse-cohere-command-a/Cohere/command-a` | fuse | unknown | Cohere Command A is tuned for RAG/enterprise chat rather than agentic coding; low. |
| 12 | `fuse-google-gemma-3-27b-it/google/gemma-3-27b-it` | fuse | unknown | 27B small open model, weak at long tool-using tasks; low. |
| 13 | `fuse-gpt-4-1-nano/gpt-4.1-nano` | fuse | unknown | "nano" is the smallest GPT-4.1; low. |
| 14 | `fuse-gpt-4o-mini/gpt-4o-mini` | fuse | unknown | "mini" small model of an older generation; low. |
| 15 | `fuse-meta-llama-llama-3-1-70b-instruct/meta-llama/Llama-3.1-70B-Instruct` | fuse | unknown | Llama 3.1 70B is an older general model, not strong at agentic coding; low. |
| 16 | `fuse-qwen-qwen3-32b/Qwen/Qwen3-32B` | fuse | unknown | 32B non-thinking dense model; low. |
| 17 | `fuse-qwen-qwen3-5-35b/Qwen/Qwen3.5-35B` | fuse | unknown | ~35B model; small by agent standards; low. |
| 18 | `fuse-qwen-qwen3-8-27b/Qwen/Qwen3.8-27B` | fuse | unknown | 27B model; small; low. |
| 19 | `siemens-llm/deepseek-v4.1-flash` | siemens-llm | unknown | "flash" distilled/fast variant of DeepSeek; low. |
| 20 | `siemens-llm/ministral-3-14b-instruct-2512` | siemens-llm | unknown | 14B Ministral; small; low. |
| 21 | `siemens-llm/qwen-3.8-27b` | siemens-llm | unknown | 27B model; small; low. |

## Excluded from routing

Fable models are deliberately excluded from every tier and role fallback because their Copilot list prices are high:

- `siemens/claude-fable-5-1` (no public list price recorded)
- `github-copilot/claude-fable-5` ($10/$50 per 1M input/output tokens)
- `github-copilot/claude-fable-5.1` ($10/$50 per 1M input/output tokens)
- `github-copilot/claude-fable-5.2` ($8/$40 per 1M input/output tokens)

## Models with unknown price

- `fuse-claude-sonnet-4-6/claude-sonnet-4-6`
- `fuse-cohere-command-a/Cohere/command-a`
- `fuse-deepseek-v4-pro/DeepSeek-V4-Pro`
- `fuse-gemini-3-1-pro-preview/gemini-3.1-pro-preview`
- `fuse-gemini-3-6-flash/gemini-3.6-flash`
- `fuse-google-gemma-3-27b-it/google/gemma-3-27b-it`
- `fuse-gpt-4-1/gpt-4.1`
- `fuse-gpt-4-1-nano/gpt-4.1-nano`
- `fuse-gpt-4o/gpt-4o`
- `fuse-gpt-4o-mini/gpt-4o-mini`
- `fuse-gpt-5-2-chat/gpt-5.2-chat`
- `fuse-gpt-5-4/gpt-5.4`
- `fuse-gpt-5-6-terra/gpt-5.6-terra`
- `fuse-gpt-oss-120b/gpt-oss-120b`
- `fuse-kimi-k2-5/Kimi-K2.5`
- `fuse-kimi-k2-6/Kimi-K2.6`
- `fuse-meta-llama-llama-3-1-70b-instruct/meta-llama/Llama-3.1-70B-Instruct`
- `fuse-qwen-qwen3-32b/Qwen/Qwen3-32B`
- `fuse-qwen-qwen3-32b-thinking/Qwen/Qwen3-32B-Thinking`
- `fuse-qwen-qwen3-5-35b/Qwen/Qwen3.5-35B`
- `fuse-qwen-qwen3-8-27b/Qwen/Qwen3.8-27B`
- `siemens/claude-opus-4-5@20251101`
- `siemens/claude-opus-4-6`
- `siemens/claude-opus-4-7`
- `siemens/claude-sonnet-4-6`
- `siemens-llm/deepseek-v4.1-flash`
- `siemens-llm/ministral-3-14b-instruct-2512`
- `siemens-llm/qwen-3.8-27b`
