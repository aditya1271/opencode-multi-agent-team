# Model routing: tiers, health and fallback

When a provider is down or over budget, the team switches to another model of the **same reasoning tier** on a
different provider, and remembers that the provider failed so later calls don't retry it straight away.

## Tiers

Every role has one tier. A role only uses models of its own tier and never falls to a lower one.

| Tier | Roles |
|---|---|
| high | architect, principal, auditor |
| mid | manager, sentinel, lead, developer, orchestrator, reviewer, critic, challenger |
| low | worker, intern |

These are the defaults (`DEFAULTS.routing.tiers` in `src/config.ts`). A role with no entry is treated as `mid`.

## Where the data lives

- `routing/tiers.json`: the source of truth. Keys: `prices` (EUR per 1M tokens in/out), `priceSources` (source/currency/rate metadata), `groups`
  (model → provider group), `models` (model → tier, group, written reason), `roles` (role → tier) and `order`
  (the ordered candidate list per tier).
- `routing/TIERS.md`: the same data as a table per tier, generated from `tiers.json`. Don't edit it by hand.
- `~/.config/opencode/opencode-multi-agent-team.json`: the lists the plugin reads at run time. `agents.<role>.model`
  is the role's candidates, main first. Copy them from the tier's `order` list.

**Order inside a tier:** all candidates with known input prices are sorted cheapest-first across providers. Models with unknown prices follow all known prices. Prices are compared in EUR per 1M input tokens; Copilot's official USD default-tier prices are converted with the dated ECB rate recorded in `tiers.json`. The order is generated from `tiers.json`, and the active `agents.<role>.model` list follows that order.

Copilot model IDs come from `opencode models` (no inference calls), not from guesses.

## Health

The plugin keeps one in-memory health table (`src/health.ts`). All parallel workers share it.

- **Failed request:** any failure marks that model unhealthy for `routing.cooldownMinutes` (default 10). This covers
  timeouts, connection errors, 4xx and 5xx, and budget or quota errors.
- **Group failure:** failures of two *different* models in the same provider group inside the window mark the whole
  group unhealthy until the later cooldown ends. One broken model, or one model failing twice, does not bench the group.
- **Recovery:** when the cooldown ends the model or group is tried again.
- Variants are ignored: the key is `provider/model`.
- The table lives in the plugin process. It is empty after an opencode restart.

Default groups (a trailing `*` matches any ending; a provider that matches no group is its own group):

| Group | Provider IDs |
|---|---|
| `fuse` | `fuse-*` |
| `siemens` | `siemens` |
| `siemens-llm` | `siemens-llm` |
| `github-copilot` | `github-copilot` |

### Settings

Put these under `routing` in `opencode-multi-agent-team.json` (user file or `.opencode/` in the project):

```json
{
  "routing": {
    "cooldownMinutes": 10,
    "groups": { "fuse": ["fuse-*"], "siemens": ["siemens"] },
    "tiers": { "worker": "low", "intern": "low", "orchestrator": "mid" }
  }
}
```

- `cooldownMinutes`: how long a failure counts. `0` turns health tracking off (every model always counts as healthy).
  A value that isn't a finite number falls back to 10.
- `groups`: group name → provider ID patterns. Objects merge by key, so your groups add to the defaults (reusing a
  default name replaces its patterns).
- `tiers`: role → `"high"`, `"mid"` or `"low"`. Merged over the defaults.

## Routing behaviour

- A **new session** starts on the first healthy candidate of its role.
- A **mid-session failure** switches to the next healthy candidate of the same tier.
- The **manager and sentinel** fallback (`src/fallback.ts`) also skips unhealthy models.
- **All same-tier candidates down:** the call fails with a message that names the tier and each provider's failure.
  It never drops to a lower tier. The run then stops through the existing "stuck" path, where you choose
  **resume**, **hint** or **stop**.

## When every same-tier candidate is down

When no healthy model of the role's tier is left, `allDownMessage` in `src/routing.ts` builds the failure text. It
names the tier, the role and each candidate with its failure, and says that no lower-tier model is used. In Teamwork
(`src/teamwork.ts`) this is an outage, not a task failure:

- The run goes to the **stuck** phase at once. The message is the run's note and appears in the news and the event log.
- **No retry is counted.** A worker's attempt counter is not raised, nothing is re-planned, and a critic/challenger
  review is not marked failed. Only the call that stops the run is recorded (event `task_fail` with `retry: false`, or
  `gate_broken` for a review).
- **Resume** clears the outage and tries the same task or review again from the first healthy candidate. If the
  providers are still down it stops again straight away without a model call.
- **Hint:** give a hint with "say" before you resume. Or **stop** the run.
- The Orchestrator (planning) and the Auditor already stop through their own "stuck" paths (`planning failed: ...`,
  `the final audit could not run: ...`) with the same message.

To avoid waiting, change `agents.<role>.model` (same tier) and resume. Cooldowns end by themselves after
`routing.cooldownMinutes`.

## Changing tiers or models

1. Edit `routing/tiers.json`: change a model's `tier`, `group` or `reason`, add a price, or move it in `order`.
2. Update the `agents.<role>.model` lists in `opencode-multi-agent-team.json` so each role lists only models of its
   tier, in `order`, with at least two provider groups.
3. To move a role to another tier, change `roles` in `tiers.json` and `routing.tiers` in the config, then redo step 2.
4. Run the check from the plugin directory:

   ```
   bun run scripts/validate-routing.ts
   ```

   It checks that every model ID exists in `opencode.json`, that every Copilot ID is in the `opencode models`
   listing, that every role's candidates belong to its tier, and that every role has candidates from at least two
   provider groups.
5. Restart opencode. **Changes load only on restart**, both the plugin code and the config files.

## Backward compatibility

A config without a `routing` section still loads: the defaults above apply and existing model lists keep working
without changes. `routing: null` is ignored and keeps the defaults. With `"cooldownMinutes": 0` no failure is
remembered, so models are never skipped.
