# Coalition Clearing Referee

Deterministic, zero-dependency JavaScript runtime for **agent coalition clearing and SLA dispute arbitration**. Engine id: `clearing`. Engine version: `0.1.0`. Hosted Worker version: `0.1.1`.

The referee takes a coalition of agents (costs, reserves, weights), a task DAG with planned and actual timing, QA outcomes and SLA deadlines, a payout contract, and optional disputes. It returns:

1. a pre-flight mechanism-design audit (individual rationality, budget balance, shirking traps, core stability);
2. DAG critical-path delay and blame attribution that separates own delay from inherited delay;
3. exact Shapley clearing with SLA penalty transfers, partial-delivery proration, and a budget-balanced ledger;
4. advisory dispute rulings with a proof and recommended adjustment, plus a canonical SHA-256 receipt.

No LLM, no network, no storage, no `Math.random`, no clock. SHA-256 uses Web Crypto (`crypto.subtle`) so the same core runs in Node.js 20+ and Cloudflare Workers.

## Layout

| Path | Role |
|---|---|
| `src/clearing_core.mjs` | Pure ES module core |
| `clearing_cli.mjs` | stdin JSON → canonical JSON stdout |
| `clearing_mcp_stdio.mjs` | JSON-RPC 2.0 stdio MCP server (10 tools) |
| `worker.mjs` + `wrangler.toml` | Stateless Worker: Streamable HTTP MCP + REST |
| `src/worker_meta.mjs` | Discovery metadata and Accept/HTML helpers imported by the Worker |
| `demo_input.json` | Spec demo fixture |
| `fixtures/glove_input.json` | Glove-game core / marginal-contribution fixture |
| `./verify check` | 36+ deterministic tests, import audit, CPU benchmark |

## Quick start

```bash
node clearing_cli.mjs < demo_input.json
./verify check
```

CLI exit codes: `0` when `status` is `ok`, `2` when `status` is `invalid_input`.

stdio MCP:

```bash
node clearing_mcp_stdio.mjs
```

The stdio server accepts newline-delimited JSON and `Content-Length` framing. `initialize` returns `engine: "clearing"`. Invalid tool input returns `isError: true`. The server writes no files.

## Input

Required: non-empty `coalition[]`, non-empty `tasks[]`, and `contract.total_pool`.

Optional: `mode` (`"coalition-clear"`), `disputes[]`, `operations[]`, `options`.

Unknown fields at any level are rejected. `options.seed` is rejected with `options.seed is not supported (engine is deterministic)`.

### Options

| Field | Default | Range |
|---|---|---|
| `tol` | `1e-9` | `[1e-12, 1e-3]` |
| `float_digits` | `9` | integer `6..12` |
| `exact_shapley_max_agents` | `12` | integer `1..12` |
| `core_max_violations_listed` | `10` | integer `0..100` |
| `counterfactual_max_tasks` | `32` | integer `1..128` |

### Operations

The nine role operations are:

`validate_coalition_contract`, `audit_contract_incentives`, `attribute_dag_delay_blame`, `compute_shapley_clearing`, `check_core_stability`, `compute_sla_settlement`, `arbitrate_disputes`, `run_counterfactual_sensitivity`, `generate_settlement_receipt`.

`operations_run` is always sorted by canonical operation name, so shuffling `operations[]` does not change `result_sha256`.

## Local vs hosted defaults

| Surface | When `operations` is omitted |
|---|---|
| Local CLI and stdio MCP | All 9 operations |
| Hosted Worker (`POST /v1/clear`, `POST /mcp`) | All operations except `run_counterfactual_sensitivity` |

The hosted Worker also applies a deterministic work budget of **20,000,000** units:

`2^n × (tasks + agents)` for exact rules, plus audit shirking reruns, plus counterfactual reruns.

When a hosted request includes both `audit_contract_incentives` and `run_counterfactual_sensitivity`, and the input has at least 10 agents and at least 96 tasks, the Worker adds a **20,000,000**-unit surcharge so that pair cannot share one request.

On the 12-agent × 128-task fixture, the hosted default stays inside the budget. An explicit `run_counterfactual_sensitivity` request stays inside the budget at the default `counterfactual_max_tasks` of 32, and is rejected at higher values such as 64 or 128. Requesting all 9 operations together on that fixture is rejected with `work_budget_exceeded`.

If a hosted request exceeds the budget, the Worker returns `invalid_input` with `work_budget_exceeded` and tells the caller to request operations separately. The local CLI has no work budget beyond the schema caps (64 agents, 128 tasks).

On the 12-agent × 128-task fixture, `./verify check` reports local Node CPU milliseconds per operation and for the combined defaults. Those box timings are not Cloudflare Workers CPU. Live check on 2026-12-28 (v0.1.0): the deployed Worker returned HTTP 200 with `status: "ok"` on 6/6 hosted-default requests for that 12-agent × 128-task fixture, with no Error 1102 (CPU limit exceeded), and its `result_sha256` matched the local CLI run with the same 8 operations. Cloudflare does not expose per-request CPU milliseconds in the response, so the exact live CPU time is not recorded; the successful responses show the hosted default completed within the Workers CPU limit. Actual Workers CPU must be measured live after deployment. Sample local measurement from `./verify check`: combined local default **8.689 ms**, combined hosted default **5.097 ms**.

`POST /v1/clear` and `POST /mcp` use the same input and output as the CLI. Pass an explicit `operations` list when you need the same `result_sha256` on local and hosted surfaces, because the omitted-`operations` defaults differ.

## Algorithms

**Schedule.** Kahn topological order with task-id tie-break. Planned forward/backward pass. `own delay = intrinsic delay + self-start delay`. `inherited delay = max(0, ready − planned_start)`. Controlling predecessor is the dependency with the latest `actual_end`; ties take the smallest task id.

**Blame.** For each late sink, walk controlling predecessors and charge `min(own, remaining)`. Blocked agents that only inherited delay receive 0 blame.

**SLA.** Same walk from each late task. A residual at a root is charged with `deadline_tighter_than_plan`.

**Characteristic function.** Use supplied `contract.coalition_values` when present. Otherwise a task is realizable by subset `S` iff its owner and all transitive dependency owners are in `S`. Task value is `value_weight × delivered`. Values are filled by subset zeta transform.

**Shapley.** Exact formula for `n ≤ 12`. Efficiency: `Σ φ_i = v(N)`.

**Gross clearing.** Largest-remainder rounding so shares sum exactly to the rounded pool.

- `shapley`: `max(0, φ_i)`
- `proportional`: `weight_i × delivered value of i's tasks`
- `vcg_bonus`: `max(0, v(N) − v(N \ {i}))` (marginal-contribution bonus split)

**Zero-basis fallback.** If every allocation weight is 0, split by agent `weight`. If every agent `weight` is also 0, split equally `1/n`. The clearing section reports `fallback: "agent_weight"` or `"equal_split"`.

**Settlement.** Quality factor: fail or below gate → `1 − fail_forfeit_fraction`; partial → `quality_score`; pass → 1. SLA penalty is `min(max_penalty_cap, rate × sla_delay_units)`, then further capped so forfeit + penalty ≤ gross. `penalty_capped` is `true` whenever `max_penalty_cap` binds or the gross-share cap binds. If any agent has inherited delay, collected SLA penalties are redistributed in proportion to inherited delay; otherwise the client retains them. Quality forfeits are always retained by the client.

**Core.** Shapley allocation is checked against every proper non-empty coalition. Audit core scales gross shares into value units.

**Disputes** (advisory; the ledger is not rewritten):

- `wrongful_delay_blame`, `upstream_blocked`, `unfair_quality_forfeit` as specified
- `underpaid_vs_core`: upheld only if the claimant belongs to a violated coalition **and** Shapley pay is strictly below marginal contribution to the grand coalition. On the glove game this upholds `L` and rejects `R1` and `R2`.

**Counterfactual.** For each task with own delay above `tol`, at most `counterfactual_max_tasks`, rerun as if it started when ready and took its planned duration, shifting downstream tasks by the change in ready time.

**Receipt.** `input_sha256` over canonical normalized input (arrays sorted by id); `ledger_sha256` over the rounded ledger.

**Hash.** Output floats are rounded to `float_digits` before hashing. `result_sha256` is SHA-256 of canonical JSON (sorted keys, compact separators) of the result before the hash field is added.

## MCP tools

| Tool | Role |
|---|---|
| `validate_coalition_contract` | Registrar |
| `audit_contract_incentives` | Mechanism auditor |
| `attribute_dag_delay_blame` | Scheduler / forensic analyst |
| `compute_shapley_clearing` | Clearing house |
| `check_core_stability` | Auditor |
| `compute_sla_settlement` | Settlement agent |
| `arbitrate_disputes` | Arbitrator |
| `run_counterfactual_sensitivity` | Investigator |
| `generate_settlement_receipt` | Notary |
| `clear_coalition_step` | Stateless batch |

Each role tool takes the same input object and forces its own operation.

## Worker endpoints

| Method | Path | Role |
|---|---|---|
| `GET`, `HEAD` | `/` | Service index JSON, or tiny HTML when `Accept` prefers `text/html` |
| `POST` | `/mcp` | Streamable HTTP MCP, JSON responses, no sessions |
| `GET`, `HEAD` | `/mcp` | HTTP 405 with `Allow: POST, OPTIONS` |
| `POST` | `/v1/clear` | REST JSON, same schema as the CLI |
| `GET`, `HEAD` | `/health` | Liveness |
| `GET`, `HEAD` | `/.well-known/agent.json` | A2A Agent Card |
| `GET`, `HEAD` | `/.well-known/agent-card.json` | Same body as `/.well-known/agent.json` |
| `GET`, `HEAD` | `/.well-known/mcp/server-card.json` | MCP server card |
| `GET`, `HEAD` | `/.well-known/mcp.json` | Same body as the MCP server card |
| `GET`, `HEAD` | `/mcp/server-card` | Same body as the MCP server card |
| `GET`, `HEAD` | `/mcp/server-card.json` | Same body as the MCP server card |
| `GET`, `HEAD` | `/.well-known/ai-catalog.json` | Single-entry AI catalog |
| `GET`, `HEAD` | `/.well-known/owners.json` | GitHub owner + repository |
| `GET`, `HEAD` | `/robots.txt` | Allow all crawlers |
| `GET`, `HEAD` | `/favicon.ico` | HTTP 204 |

Responses include CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS`). `OPTIONS` returns HTTP 204 so browser MCP clients can preflight. Static discovery documents use `Cache-Control: public, max-age=300`. `GET /` sends `Vary: Accept`. Unsupported methods on known discovery paths return HTTP 405 with `Allow: GET, HEAD, OPTIONS`. Unknown paths return HTTP 404 JSON `{"error":"not_found","path":...,"see":"/"}`. `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` stay 404 because this Worker has no OAuth. `worker.mjs` exports only the default fetch handler so the Workers runtime can boot.

## Live deployment

Live deployment (Cloudflare Workers Free Tier, stateless, no bindings): `https://coalition-clearing-referee.j-meitz.workers.dev`

Worker v0.1.1 is live (deployed 2026-12-29 at approximately 5:24 PM ET). MCP Registry: `io.github.jmeitz-claw/coalition-clearing-referee@0.1.1`.

- MCP (Streamable HTTP): `POST https://coalition-clearing-referee.j-meitz.workers.dev/mcp`
- REST: `POST https://coalition-clearing-referee.j-meitz.workers.dev/v1/clear`
- A2A Agent Card: `GET https://coalition-clearing-referee.j-meitz.workers.dev/.well-known/agent.json`
- MCP Server Card: `GET https://coalition-clearing-referee.j-meitz.workers.dev/.well-known/mcp/server-card.json`
- Health: `GET https://coalition-clearing-referee.j-meitz.workers.dev/health`
- Discovery routes added in v0.1.1: `/`, `/robots.txt`, `/.well-known/agent-card.json`, `/.well-known/mcp.json`, `/.well-known/ai-catalog.json`, `/.well-known/owners.json`

`wrangler.toml` sets `workers_dev = true` so the Worker is served at this workers.dev URL. Do not deploy changes without explicit approval.

Live verification of v0.1.1 on 2026-12-29 at approximately 5:25 PM ET: all new discovery routes returned HTTP 200, and `/favicon.ico` returned HTTP 204. `/health` reported `worker_version` `0.1.1`. MCP `tools/list` returned 10 tools. `POST /v1/clear` on the demo input returned `result_sha256` `eabc5ff7853b3e453094e4cceac6c36c1d1e963df37cc2da4779ef81442a5b5d`, matching the CLI.

Earlier live verification of v0.1.0 on 2026-12-28 returned HTTP 200 for `/health`, the Agent Card, and the Server Card, and HTTP 204 with CORS headers for `OPTIONS /mcp`. `POST /v1/clear` and `POST /mcp` `tools/call` (`clear_coalition_step`) on `demo_input.json` returned the same `result_sha256` as `node clearing_cli.mjs` for the same operations, both with the explicit operations list and with `operations` omitted (hosted 8-operation default). The glove fixture upheld `L` and rejected `R1` and `R2`. Empty and invalid-JSON bodies returned HTTP 400 with a `result_sha256` that matches the recomputed canonical hash. The 12-agent × 128-task fixture with `operations` omitted returned HTTP 200 on all 6 live requests.

## Caps and rejections

Rejected as `invalid_input`: unknown fields, `options.seed`, DAG cycles, `actual_start` earlier than the latest dependency `actual_end − tol`, negative costs/pools/durations, non-finite numbers, magnitudes above `1e12`, more than 64 agents, more than 128 tasks, duplicate ids, `shapley` or `vcg_bonus` with more than `exact_shapley_max_agents` agents (use `proportional`), incomplete or unsorted `coalition_values`.

64 agents with `proportional` is accepted.

## Verify

```bash
./verify check
```

Runs the spec tests (including glove-game marginal contribution, shuffle invariance, cycle detection, zero-basis fallback, `penalty_capped`, `options.seed` rejection, stdio MCP, Worker hash parity, and discovery routes), a zero-npm import audit, a Worker export audit, a local `wrangler dev --local` startup check, and a CPU benchmark on the 12×128 fixture.

## License

MIT
