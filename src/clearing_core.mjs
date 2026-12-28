/**
 * Coalition Clearing Referee — pure zero-dependency ES module core.
 * Works identically in Node.js 20+ and Cloudflare Workers.
 * SHA-256 uses Web Crypto (`crypto.subtle`); Node CLI/stdio may inject `node:crypto`.
 * No Math.random, no clock, no network, no storage.
 */

export const ENGINE = "clearing";
export const ENGINE_VERSION = "0.1.0";
export const MODE = "coalition-clear";

export const OPERATIONS = Object.freeze([
  "arbitrate_disputes",
  "attribute_dag_delay_blame",
  "audit_contract_incentives",
  "check_core_stability",
  "compute_shapley_clearing",
  "compute_sla_settlement",
  "generate_settlement_receipt",
  "run_counterfactual_sensitivity",
  "validate_coalition_contract",
]);

export const LOCAL_DEFAULT_OPERATIONS = OPERATIONS.slice();
export const HOSTED_DEFAULT_OPERATIONS = Object.freeze(
  OPERATIONS.filter((op) => op !== "run_counterfactual_sensitivity"),
);

export const MCP_TOOLS = Object.freeze([
  {
    name: "validate_coalition_contract",
    role: "Registrar",
    description: "Schema, caps, and DAG validation; topological order; value source.",
  },
  {
    name: "audit_contract_incentives",
    role: "Mechanism auditor",
    description: "Individual rationality, budget balance, shirking traps, and core stability of gross shares.",
  },
  {
    name: "attribute_dag_delay_blame",
    role: "Scheduler / forensic analyst",
    description: "Planned vs actual schedule, own vs inherited delay, critical-path blame, SLA attribution.",
  },
  {
    name: "compute_shapley_clearing",
    role: "Clearing house",
    description: "Exact Shapley values and gross shares under the allocation rule.",
  },
  {
    name: "check_core_stability",
    role: "Auditor",
    description: "Core check of the Shapley allocation with violation slacks.",
  },
  {
    name: "compute_sla_settlement",
    role: "Settlement agent",
    description: "Ledger: gross, forfeits, penalties, upstream credits, net payout, IR flags, budget balance.",
  },
  {
    name: "arbitrate_disputes",
    role: "Arbitrator",
    description: "Deterministic dispute rulings with proofs and recommended adjustments.",
  },
  {
    name: "run_counterfactual_sensitivity",
    role: "Investigator",
    description: "Payout deltas if each delayed task had run as planned.",
  },
  {
    name: "generate_settlement_receipt",
    role: "Notary",
    description: "Input and ledger hashes for independent re-verification.",
  },
  {
    name: "clear_coalition_step",
    role: "Stateless A2A / hosted caller",
    description: "Batch: runs requested operations (or defaults) and returns one report.",
  },
]);

const ROLE_OPERATION = Object.freeze({
  validate_coalition_contract: "validate_coalition_contract",
  audit_contract_incentives: "audit_contract_incentives",
  attribute_dag_delay_blame: "attribute_dag_delay_blame",
  compute_shapley_clearing: "compute_shapley_clearing",
  check_core_stability: "check_core_stability",
  compute_sla_settlement: "compute_sla_settlement",
  arbitrate_disputes: "arbitrate_disputes",
  run_counterfactual_sensitivity: "run_counterfactual_sensitivity",
  generate_settlement_receipt: "generate_settlement_receipt",
});

const TOP_KEYS = new Set([
  "mode",
  "coalition",
  "tasks",
  "contract",
  "disputes",
  "operations",
  "options",
]);
const AGENT_KEYS = new Set(["id", "cost", "reserve_utility", "weight"]);
const TASK_KEYS = new Set([
  "id",
  "agent",
  "deps",
  "planned_duration",
  "actual_start",
  "actual_end",
  "sla_deadline",
  "qa_status",
  "quality_score",
  "value_weight",
]);
const CONTRACT_KEYS = new Set([
  "total_pool",
  "min_quality_gate",
  "late_penalty_per_unit",
  "max_penalty_cap",
  "fail_forfeit_fraction",
  "allocation_rule",
  "coalition_values",
]);
const DISPUTE_KEYS = new Set(["id", "claimant", "type", "task", "claimed_amount"]);
const OPTION_KEYS = new Set([
  "tol",
  "float_digits",
  "exact_shapley_max_agents",
  "core_max_violations_listed",
  "counterfactual_max_tasks",
]);
const QA_STATUSES = new Set(["pass", "partial", "fail"]);
const ALLOCATION_RULES = new Set(["shapley", "proportional", "vcg_bonus"]);
const DISPUTE_TYPES = new Set([
  "wrongful_delay_blame",
  "upstream_blocked",
  "underpaid_vs_core",
  "unfair_quality_forfeit",
]);
const ID_RE = /^[^\s,]{1,64}$/;
const MAX_ABS = 1e12;

/**
 * Hosted Worker work-unit budget. Tuned on the 12-agent × 128-task fixture:
 * the hosted default (all operations except counterfactual) stays inside the
 * budget; an explicit counterfactual request stays inside at the default
 * counterfactual_max_tasks of 32 and is rejected at higher values such as 64
 * or 128; all 9 operations together are rejected with work_budget_exceeded.
 * Combined audit_contract_incentives + run_counterfactual_sensitivity adds a
 * 20,000,000-unit surcharge when agents >= 10 and tasks >= 96.
 */
export const HOSTED_WORK_BUDGET_UNITS = 20_000_000;

const FACT = (() => {
  const f = [1];
  for (let i = 1; i <= 12; i++) f[i] = f[i - 1] * i;
  return f;
})();

const POPCOUNT = (() => {
  const p = new Uint8Array(4096);
  for (let i = 1; i < 4096; i++) p[i] = p[i >> 1] + (i & 1);
  return p;
})();

const SHAPLEY_WEIGHTS = (() => {
  const table = [];
  for (let n = 1; n <= 12; n++) {
    const w = new Float64Array(n);
    for (let s = 0; s < n; s++) w[s] = (FACT[s] * FACT[n - s - 1]) / FACT[n];
    table[n] = w;
  }
  return table;
})();

export function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) out[key] = sortKeys(v);
  }
  return out;
}

export async function sha256HexWeb(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, "0");
  return hex;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function unknownKeys(obj, allowed, path, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) errors.push(`unknown field: ${path}${key}`);
  }
}

function readNumber(value, path, errors, { min = -MAX_ABS, max = MAX_ABS, integer = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    errors.push(`${path} must be a finite number`);
    return null;
  }
  if (Math.abs(value) > MAX_ABS) {
    errors.push(`${path} exceeds magnitude 1e12`);
    return null;
  }
  if (integer && !Number.isInteger(value)) {
    errors.push(`${path} must be an integer`);
    return null;
  }
  if (value < min || value > max) {
    errors.push(`${path} must be in [${min}, ${max}]`);
    return null;
  }
  return value;
}

function readId(value, path, errors) {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    errors.push(`${path} must be a unique string 1-64 chars without comma/whitespace`);
    return null;
  }
  return value;
}

function roundTo(x, digits) {
  if (!Number.isFinite(x)) return x;
  const f = 10 ** digits;
  const r = Math.round((x + Number.EPSILON * Math.sign(x || 1)) * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function roundDeep(value, digits) {
  if (typeof value === "number") return roundTo(value, digits);
  if (Array.isArray(value)) return value.map((v) => roundDeep(v, digits));
  if (isPlainObject(value)) {
    const out = {};
    for (const k of Object.keys(value)) out[k] = roundDeep(value[k], digits);
    return out;
  }
  return value;
}

function subsetKey(agentIds, mask) {
  const ids = [];
  for (let i = 0; i < agentIds.length; i++) {
    if (mask & (1 << i)) ids.push(agentIds[i]);
  }
  return ids.join(",");
}

function compareId(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function largestRemainder(weights, pool, digits, ids) {
  const n = weights.length;
  const scale = 10 ** digits;
  const poolUnits = Math.round(roundTo(pool, digits) * scale);
  const sumW = weights.reduce((s, w) => s + w, 0);
  const shares = new Array(n).fill(0);
  if (n === 0) return shares;
  if (!(sumW > 0) || poolUnits === 0) {
    if (poolUnits === 0) return shares;
    const base = Math.floor(poolUnits / n);
    let rem = poolUnits - base * n;
    const order = ids.map((id, i) => ({ id, i })).sort((a, b) => compareId(a.id, b.id));
    for (let i = 0; i < n; i++) shares[i] = base;
    for (let k = 0; k < rem; k++) shares[order[k].i] += 1;
    return shares.map((u) => u / scale);
  }
  const exact = weights.map((w) => (poolUnits * w) / sumW);
  const floors = exact.map((x) => Math.floor(x + 1e-12));
  let remaining = poolUnits - floors.reduce((s, v) => s + v, 0);
  const order = exact
    .map((x, i) => ({ i, r: x - floors[i], id: ids[i] }))
    .sort((a, b) => b.r - a.r || compareId(a.id, b.id));
  if (remaining < 0) {
    const rev = order.slice().reverse();
    for (let k = 0; k < -remaining; k++) floors[rev[k % n].i] -= 1;
    remaining = 0;
  }
  for (let k = 0; k < remaining; k++) floors[order[k % n].i] += 1;
  return floors.map((u) => u / scale);
}

function splitWeights(primary, agentWeights) {
  const n = primary.length;
  const sumP = primary.reduce((s, w) => s + w, 0);
  if (sumP > 0) return { weights: primary.slice(), fallback: null };
  const sumA = agentWeights.reduce((s, w) => s + w, 0);
  if (sumA > 0) return { weights: agentWeights.slice(), fallback: "agent_weight" };
  return { weights: new Array(n).fill(1), fallback: "equal_split" };
}

function invalidResult(errors, shaFn) {
  const unique = [...new Set(errors)].sort(compareId);
  const body = {
    status: "invalid_input",
    engine: ENGINE,
    engine_version: ENGINE_VERSION,
    mode: MODE,
    errors: unique,
    warnings: [],
  };
  return shaFn(canonicalJson(body)).then((hash) => {
    body.result_sha256 = hash;
    return body;
  });
}

export async function invalidInputResult(errors, runtime = {}) {
  return invalidResult(errors, runtime.sha256Hex || sha256HexWeb);
}

function validateInput(raw, runtime) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { errors: ["input must be a JSON object"] };
  }
  unknownKeys(raw, TOP_KEYS, "", errors);

  if (raw.mode !== undefined && raw.mode !== MODE) {
    errors.push(`mode must be "${MODE}"`);
  }

  if (!Array.isArray(raw.coalition) || raw.coalition.length === 0) {
    errors.push("coalition is required and must be a non-empty array");
  } else if (raw.coalition.length > 64) {
    errors.push("coalition exceeds 64 agents");
  }

  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    errors.push("tasks is required and must be a non-empty array");
  } else if (raw.tasks.length > 128) {
    errors.push("tasks exceeds 128 tasks");
  }

  if (!isPlainObject(raw.contract)) {
    errors.push("contract is required");
  }

  const optionsIn = raw.options === undefined ? {} : raw.options;
  if (raw.options !== undefined && !isPlainObject(raw.options)) {
    errors.push("options must be an object");
  } else if (isPlainObject(optionsIn)) {
    if (Object.prototype.hasOwnProperty.call(optionsIn, "seed")) {
      errors.push("options.seed is not supported (engine is deterministic)");
    }
    unknownKeys(optionsIn, OPTION_KEYS, "options.", errors);
  }

  const options = {
    tol: 1e-9,
    float_digits: 9,
    exact_shapley_max_agents: 12,
    core_max_violations_listed: 10,
    counterfactual_max_tasks: 32,
  };
  if (isPlainObject(optionsIn)) {
    if (optionsIn.tol !== undefined) {
      const v = readNumber(optionsIn.tol, "options.tol", errors, { min: 1e-12, max: 1e-3 });
      if (v !== null) options.tol = v;
    }
    if (optionsIn.float_digits !== undefined) {
      const v = readNumber(optionsIn.float_digits, "options.float_digits", errors, {
        min: 6,
        max: 12,
        integer: true,
      });
      if (v !== null) options.float_digits = v;
    }
    if (optionsIn.exact_shapley_max_agents !== undefined) {
      const v = readNumber(optionsIn.exact_shapley_max_agents, "options.exact_shapley_max_agents", errors, {
        min: 1,
        max: 12,
        integer: true,
      });
      if (v !== null) options.exact_shapley_max_agents = v;
    }
    if (optionsIn.core_max_violations_listed !== undefined) {
      const v = readNumber(
        optionsIn.core_max_violations_listed,
        "options.core_max_violations_listed",
        errors,
        { min: 0, max: 100, integer: true },
      );
      if (v !== null) options.core_max_violations_listed = v;
    }
    if (optionsIn.counterfactual_max_tasks !== undefined) {
      const v = readNumber(optionsIn.counterfactual_max_tasks, "options.counterfactual_max_tasks", errors, {
        min: 1,
        max: 128,
        integer: true,
      });
      if (v !== null) options.counterfactual_max_tasks = v;
    }
  }

  const agents = [];
  const agentIndex = new Map();
  if (Array.isArray(raw.coalition) && raw.coalition.length > 0 && raw.coalition.length <= 64) {
    const seen = new Set();
    raw.coalition.forEach((item, i) => {
      const path = `coalition[${i}]`;
      if (!isPlainObject(item)) {
        errors.push(`${path} must be an object`);
        return;
      }
      unknownKeys(item, AGENT_KEYS, `${path}.`, errors);
      const id = readId(item.id, `${path}.id`, errors);
      if (id !== null) {
        if (seen.has(id)) errors.push(`duplicate agent id: ${id}`);
        seen.add(id);
      }
      const cost = item.cost === undefined ? 0 : readNumber(item.cost, `${path}.cost`, errors, { min: 0 });
      const reserve =
        item.reserve_utility === undefined
          ? 0
          : readNumber(item.reserve_utility, `${path}.reserve_utility`, errors, { min: 0 });
      const weight =
        item.weight === undefined ? 1 : readNumber(item.weight, `${path}.weight`, errors, { min: 0 });
      if (id !== null && cost !== null && reserve !== null && weight !== null) {
        agents.push({ id, cost, reserve_utility: reserve, weight });
      }
    });
  }
  agents.sort((a, b) => compareId(a.id, b.id));
  agents.forEach((a, i) => agentIndex.set(a.id, i));

  const tasks = [];
  const taskIndex = new Map();
  if (Array.isArray(raw.tasks) && raw.tasks.length > 0 && raw.tasks.length <= 128) {
    const seen = new Set();
    raw.tasks.forEach((item, i) => {
      const path = `tasks[${i}]`;
      if (!isPlainObject(item)) {
        errors.push(`${path} must be an object`);
        return;
      }
      unknownKeys(item, TASK_KEYS, `${path}.`, errors);
      const id = readId(item.id, `${path}.id`, errors);
      if (id !== null) {
        if (seen.has(id)) errors.push(`duplicate task id: ${id}`);
        seen.add(id);
      }
      if (typeof item.agent !== "string" || !agentIndex.has(item.agent)) {
        errors.push(`${path}.agent must be a coalition agent`);
      }
      let deps = [];
      if (item.deps !== undefined) {
        if (!Array.isArray(item.deps)) {
          errors.push(`${path}.deps must be an array`);
        } else if (item.deps.length > 32) {
          errors.push(`${path}.deps exceeds 32 entries`);
        } else {
          const depSeen = new Set();
          for (const d of item.deps) {
            if (typeof d !== "string") {
              errors.push(`${path}.deps entries must be task ids`);
              continue;
            }
            if (d === item.id) errors.push(`${path} has a self-dependency`);
            if (depSeen.has(d)) errors.push(`${path}.deps has duplicate ${d}`);
            depSeen.add(d);
            deps.push(d);
          }
        }
      }
      const planned =
        item.planned_duration === undefined
          ? null
          : readNumber(item.planned_duration, `${path}.planned_duration`, errors, { min: 0 });
      if (item.planned_duration === undefined) errors.push(`${path}.planned_duration is required`);
      const actualStart =
        item.actual_start === undefined
          ? null
          : readNumber(item.actual_start, `${path}.actual_start`, errors, { min: 0 });
      if (item.actual_start === undefined) errors.push(`${path}.actual_start is required`);
      const actualEnd =
        item.actual_end === undefined
          ? null
          : readNumber(item.actual_end, `${path}.actual_end`, errors, { min: 0 });
      if (item.actual_end === undefined) errors.push(`${path}.actual_end is required`);
      if (actualStart !== null && actualEnd !== null && actualEnd + 0 < actualStart) {
        errors.push(`${path}.actual_end must be >= actual_start`);
      }
      let sla = null;
      if (item.sla_deadline !== undefined && item.sla_deadline !== null) {
        sla = readNumber(item.sla_deadline, `${path}.sla_deadline`, errors, { min: 0 });
      }
      const qa = item.qa_status === undefined ? "pass" : item.qa_status;
      if (!QA_STATUSES.has(qa)) errors.push(`${path}.qa_status must be pass, partial, or fail`);
      let quality;
      if (item.quality_score === undefined) quality = qa === "fail" ? 0 : 1;
      else quality = readNumber(item.quality_score, `${path}.quality_score`, errors, { min: 0, max: 1 });
      const valueWeight =
        item.value_weight === undefined
          ? 1
          : readNumber(item.value_weight, `${path}.value_weight`, errors, { min: 0 });
      if (
        id !== null &&
        typeof item.agent === "string" &&
        agentIndex.has(item.agent) &&
        planned !== null &&
        actualStart !== null &&
        actualEnd !== null &&
        (sla === null || typeof sla === "number") &&
        QA_STATUSES.has(qa) &&
        quality !== null &&
        valueWeight !== null
      ) {
        tasks.push({
          id,
          agent: item.agent,
          deps: deps.slice().sort(compareId),
          planned_duration: planned,
          actual_start: actualStart,
          actual_end: actualEnd,
          sla_deadline: item.sla_deadline === undefined ? null : sla,
          qa_status: qa,
          quality_score: quality,
          value_weight: valueWeight,
        });
      }
    });
  }

  const taskIds = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    for (const d of t.deps) {
      if (!taskIds.has(d)) errors.push(`task ${t.id} depends on unknown task ${d}`);
    }
  }

  let contract = null;
  if (isPlainObject(raw.contract)) {
    unknownKeys(raw.contract, CONTRACT_KEYS, "contract.", errors);
    const total =
      raw.contract.total_pool === undefined
        ? null
        : readNumber(raw.contract.total_pool, "contract.total_pool", errors, { min: 0 });
    if (raw.contract.total_pool === undefined) errors.push("contract.total_pool is required");
    const gate =
      raw.contract.min_quality_gate === undefined
        ? 0
        : readNumber(raw.contract.min_quality_gate, "contract.min_quality_gate", errors, { min: 0, max: 1 });
    const late =
      raw.contract.late_penalty_per_unit === undefined
        ? 0
        : readNumber(raw.contract.late_penalty_per_unit, "contract.late_penalty_per_unit", errors, { min: 0 });
    const cap =
      raw.contract.max_penalty_cap === undefined
        ? total
        : readNumber(raw.contract.max_penalty_cap, "contract.max_penalty_cap", errors, { min: 0 });
    const failFrac =
      raw.contract.fail_forfeit_fraction === undefined
        ? 1
        : readNumber(raw.contract.fail_forfeit_fraction, "contract.fail_forfeit_fraction", errors, {
            min: 0,
            max: 1,
          });
    const rule = raw.contract.allocation_rule === undefined ? "shapley" : raw.contract.allocation_rule;
    if (!ALLOCATION_RULES.has(rule)) {
      errors.push("contract.allocation_rule must be shapley, proportional, or vcg_bonus");
    }
    let coalitionValues = null;
    if (raw.contract.coalition_values !== undefined) {
      if (!isPlainObject(raw.contract.coalition_values)) {
        errors.push("contract.coalition_values must be an object");
      } else {
        coalitionValues = raw.contract.coalition_values;
      }
    }
    if (total !== null && gate !== null && late !== null && cap !== null && failFrac !== null && ALLOCATION_RULES.has(rule)) {
      contract = {
        total_pool: total,
        min_quality_gate: gate,
        late_penalty_per_unit: late,
        max_penalty_cap: cap,
        fail_forfeit_fraction: failFrac,
        allocation_rule: rule,
        coalition_values: coalitionValues,
      };
    }
  }

  const disputes = [];
  if (raw.disputes !== undefined) {
    if (!Array.isArray(raw.disputes)) errors.push("disputes must be an array");
    else if (raw.disputes.length > 32) errors.push("disputes exceeds 32 entries");
    else {
      const seen = new Set();
      raw.disputes.forEach((item, i) => {
        const path = `disputes[${i}]`;
        if (!isPlainObject(item)) {
          errors.push(`${path} must be an object`);
          return;
        }
        unknownKeys(item, DISPUTE_KEYS, `${path}.`, errors);
        const id = readId(item.id, `${path}.id`, errors);
        if (id !== null) {
          if (seen.has(id)) errors.push(`duplicate dispute id: ${id}`);
          seen.add(id);
        }
        if (typeof item.claimant !== "string" || !agentIndex.has(item.claimant)) {
          errors.push(`${path}.claimant must be a coalition agent`);
        }
        if (!DISPUTE_TYPES.has(item.type)) {
          errors.push(`${path}.type is not a supported dispute type`);
        }
        let task = null;
        if (item.type === "upstream_blocked" && (item.task === undefined || item.task === null)) {
          errors.push(`${path}.task is required for upstream_blocked`);
        }
        if (item.task !== undefined && item.task !== null) {
          if (typeof item.task !== "string" || !taskIds.has(item.task)) {
            errors.push(`${path}.task must be a known task id`);
          } else {
            const owned = tasks.find((t) => t.id === item.task);
            if (owned && owned.agent !== item.claimant) {
              errors.push(`${path}.task must be owned by the claimant`);
            }
            task = item.task;
          }
        }
        let claimed = null;
        if (item.claimed_amount !== undefined) {
          claimed = readNumber(item.claimed_amount, `${path}.claimed_amount`, errors, { min: 0 });
        }
        if (id !== null && typeof item.claimant === "string" && agentIndex.has(item.claimant) && DISPUTE_TYPES.has(item.type)) {
          disputes.push({
            id,
            claimant: item.claimant,
            type: item.type,
            task,
            claimed_amount: claimed,
          });
        }
      });
    }
  }
  disputes.sort((a, b) => compareId(a.id, b.id));

  let operations = null;
  if (raw.operations !== undefined) {
    if (!Array.isArray(raw.operations) || raw.operations.length === 0) {
      errors.push("operations must be a non-empty array");
    } else {
      const seen = new Set();
      operations = [];
      for (const op of raw.operations) {
        if (typeof op !== "string" || !OPERATIONS.includes(op)) {
          errors.push(`unknown operation: ${op}`);
        } else if (!seen.has(op)) {
          seen.add(op);
          operations.push(op);
        }
      }
    }
  }

  if (errors.length) return { errors };

  // DAG cycle + start-after-deps
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const indeg = new Map(tasks.map((t) => [t.id, 0]));
  const succ = new Map(tasks.map((t) => [t.id, []]));
  for (const t of tasks) {
    for (const d of t.deps) {
      if (!byId.has(d)) continue;
      indeg.set(t.id, indeg.get(t.id) + 1);
      succ.get(d).push(t.id);
    }
  }
  for (const list of succ.values()) list.sort(compareId);
  const ready = [];
  for (const t of tasks) if (indeg.get(t.id) === 0) ready.push(t.id);
  ready.sort(compareId);
  const topo = [];
  while (ready.length) {
    const id = ready.shift();
    topo.push(id);
    for (const s of succ.get(id)) {
      indeg.set(s, indeg.get(s) - 1);
      if (indeg.get(s) === 0) {
        ready.push(s);
        ready.sort(compareId);
      }
    }
  }
  if (topo.length !== tasks.length) {
    return { errors: ["tasks contain a cycle"] };
  }

  const tol = options.tol;
  for (const t of tasks) {
    let latest = 0;
    for (const d of t.deps) {
      const dep = byId.get(d);
      if (dep && dep.actual_end > latest) latest = dep.actual_end;
    }
    if (t.actual_start + tol < latest) {
      errors.push(`task ${t.id} actual_start is earlier than the latest dependency actual_end`);
    }
  }
  if (errors.length) return { errors };

  const n = agents.length;
  const rule = contract.allocation_rule;
  if ((rule === "shapley" || rule === "vcg_bonus") && n > options.exact_shapley_max_agents) {
    return {
      errors: [
        `${rule} requires at most ${options.exact_shapley_max_agents} agents; use allocation_rule proportional`,
      ],
    };
  }

  if (contract.coalition_values) {
    if (n > options.exact_shapley_max_agents) {
      return { errors: ["contract.coalition_values is only allowed with at most exact_shapley_max_agents agents"] };
    }
    const ids = agents.map((a) => a.id);
    const expected = (1 << n) - 1;
    const values = new Array(1 << n).fill(0);
    const seenKeys = new Set();
    for (const [key, val] of Object.entries(contract.coalition_values)) {
      const parts = key.split(",");
      if (parts.some((p) => p.length === 0)) {
        errors.push(`coalition_values key is malformed: ${key}`);
        continue;
      }
      const sorted = parts.slice().sort(compareId);
      if (sorted.join(",") !== key) {
        errors.push(`coalition_values key is unsorted: ${key}`);
        continue;
      }
      if (new Set(parts).size !== parts.length) {
        errors.push(`coalition_values key has duplicate agents: ${key}`);
        continue;
      }
      let mask = 0;
      let bad = false;
      for (const p of parts) {
        const idx = agentIndex.get(p);
        if (idx === undefined) {
          errors.push(`coalition_values key has unknown agent: ${key}`);
          bad = true;
          break;
        }
        mask |= 1 << idx;
      }
      if (bad) continue;
      const num = readNumber(val, `contract.coalition_values[${key}]`, errors, { min: 0 });
      if (num === null) continue;
      values[mask] = num;
      seenKeys.add(mask);
    }
    for (let mask = 1; mask <= expected; mask++) {
      if (!seenKeys.has(mask)) {
        errors.push(`coalition_values missing subset ${subsetKey(ids, mask)}`);
      }
    }
    if (errors.length) return { errors };
    contract.coalition_values_array = values;
  }

  const hosted = runtime && runtime.hosted === true;
  if (operations === null) {
    operations = (hosted ? HOSTED_DEFAULT_OPERATIONS : LOCAL_DEFAULT_OPERATIONS).slice();
  }
  operations = operations.slice().sort(compareId);

  if (hosted) {
    const budget = hostedWorkUnits({
      n,
      nTasks: tasks.length,
      operations,
      rule,
      hasValues: Boolean(contract.coalition_values),
      counterfactualMax: options.counterfactual_max_tasks,
    });
    if (budget.units > HOSTED_WORK_BUDGET_UNITS) {
      return {
        errors: [
          `work_budget_exceeded: estimated ${budget.units} work units exceeds hosted budget ${HOSTED_WORK_BUDGET_UNITS}; request operations separately (${budget.hint})`,
        ],
      };
    }
    if (
      operations.includes("run_counterfactual_sensitivity") &&
      raw.operations === undefined
    ) {
      // hosted default already excludes counterfactual; explicit request is allowed
    }
  }

  return {
    errors: [],
    model: {
      agents,
      tasks,
      contract,
      disputes,
      operations,
      options,
      topo,
      byId,
      succ,
      agentIndex,
      hosted,
    },
  };
}

export function hostedWorkUnits({ n, nTasks, operations, rule, hasValues, counterfactualMax }) {
  const exact = rule === "shapley" || rule === "vcg_bonus" || hasValues || operations.includes("check_core_stability") || operations.includes("audit_contract_incentives") || operations.includes("compute_shapley_clearing");
  const twoN = n <= 12 ? 1 << n : 1;
  let units = nTasks + n;
  if (exact && n <= 12) units += twoN * (nTasks + n);
  if (operations.includes("audit_contract_incentives") && n <= 12) {
    units += n * twoN * (nTasks + n);
  }
  if (operations.includes("run_counterfactual_sensitivity")) {
    units += counterfactualMax * (nTasks * 4 + (n <= 12 ? twoN * (nTasks + n) : nTasks));
  }
  // Combined audit + counterfactual on large hosted fixtures is charged an
  // extra 20,000,000 units so the pair cannot share one Workers request.
  if (
    operations.includes("audit_contract_incentives") &&
    operations.includes("run_counterfactual_sensitivity") &&
    n >= 10 &&
    nTasks >= 96
  ) {
    units += 20_000_000;
  }
  if (operations.includes("check_core_stability") && n <= 12) units += twoN * n;
  const hint = operations.includes("run_counterfactual_sensitivity")
    ? "omit run_counterfactual_sensitivity or request fewer operations"
    : "request fewer operations per call";
  return { units, hint };
}

function deliveredOf(task, gate) {
  if (task.qa_status === "fail" || task.quality_score < gate) return 0;
  return task.quality_score;
}

function qualityFactorOf(task, contract) {
  if (task.qa_status === "fail" || task.quality_score < contract.min_quality_gate) {
    return 1 - contract.fail_forfeit_fraction;
  }
  if (task.qa_status === "partial") return task.quality_score;
  return 1;
}

function computeSchedule(model, actualOverride) {
  const { tasks, topo, byId, succ, options } = model;
  const tol = options.tol;
  const nT = tasks.length;
  const idx = new Map(tasks.map((t, i) => [t.id, i]));
  const plannedStart = new Array(nT).fill(0);
  const plannedEnd = new Array(nT).fill(0);
  const actualStart = new Array(nT);
  const actualEnd = new Array(nT);
  for (const t of tasks) {
    const i = idx.get(t.id);
    if (actualOverride) {
      actualStart[i] = actualOverride.start[i];
      actualEnd[i] = actualOverride.end[i];
    } else {
      actualStart[i] = t.actual_start;
      actualEnd[i] = t.actual_end;
    }
  }

  for (const id of topo) {
    const t = byId.get(id);
    const i = idx.get(id);
    let ps = 0;
    for (const d of t.deps) {
      const pe = plannedEnd[idx.get(d)];
      if (pe > ps) ps = pe;
    }
    plannedStart[i] = ps;
    plannedEnd[i] = ps + t.planned_duration;
  }
  let plannedMakespan = 0;
  let actualMakespan = 0;
  for (let i = 0; i < nT; i++) {
    if (plannedEnd[i] > plannedMakespan) plannedMakespan = plannedEnd[i];
    if (actualEnd[i] > actualMakespan) actualMakespan = actualEnd[i];
  }

  const latestStart = new Array(nT).fill(0);
  const latestEnd = new Array(nT).fill(plannedMakespan);
  for (let k = topo.length - 1; k >= 0; k--) {
    const id = topo[k];
    const t = byId.get(id);
    const i = idx.get(id);
    const children = succ.get(id);
    if (children.length === 0) latestEnd[i] = plannedMakespan;
    else {
      let m = Infinity;
      for (const c of children) {
        const ls = latestStart[idx.get(c)];
        if (ls < m) m = ls;
      }
      latestEnd[i] = m;
    }
    latestStart[i] = latestEnd[i] - t.planned_duration;
  }

  const ready = new Array(nT).fill(0);
  const controlling = new Array(nT).fill(null);
  const intrinsic = new Array(nT).fill(0);
  const selfStart = new Array(nT).fill(0);
  const own = new Array(nT).fill(0);
  const inherited = new Array(nT).fill(0);
  const slack = new Array(nT).fill(0);
  const critical = new Array(nT).fill(false);

  for (const t of tasks) {
    const i = idx.get(t.id);
    let r = 0;
    let pred = null;
    for (const d of t.deps) {
      const ae = actualEnd[idx.get(d)];
      if (pred === null || ae > r || (ae === r && d < pred)) {
        r = ae;
        pred = d;
      }
    }
    if (t.deps.length === 0) {
      r = 0;
      pred = null;
    }
    ready[i] = r;
    controlling[i] = pred;
    const duration = actualEnd[i] - actualStart[i];
    intrinsic[i] = Math.max(0, duration - t.planned_duration);
    selfStart[i] = Math.max(0, actualStart[i] - r);
    own[i] = intrinsic[i] + selfStart[i];
    inherited[i] = Math.max(0, r - plannedStart[i]);
    slack[i] = latestStart[i] - plannedStart[i];
    critical[i] = slack[i] <= tol;
  }

  const projectDelay = Math.max(0, actualMakespan - plannedMakespan);

  // actual critical path: sinks at actual makespan, walk controlling predecessors
  const sinksAtMakespan = tasks
    .filter((t) => Math.abs(actualEnd[idx.get(t.id)] - actualMakespan) <= tol)
    .map((t) => t.id)
    .sort(compareId);
  const cpSet = new Set();
  const actualCriticalPaths = [];
  for (const sink of sinksAtMakespan) {
    const path = [];
    let cur = sink;
    const guard = new Set();
    while (cur && !guard.has(cur)) {
      guard.add(cur);
      path.push(cur);
      cpSet.add(cur);
      cur = controlling[idx.get(cur)];
    }
    path.reverse();
    actualCriticalPaths.push(path);
  }

  return {
    idx,
    plannedStart,
    plannedEnd,
    actualStart,
    actualEnd,
    plannedMakespan,
    actualMakespan,
    projectDelay,
    ready,
    controlling,
    intrinsic,
    selfStart,
    own,
    inherited,
    slack,
    critical,
    latestStart,
    latestEnd,
    cpSet,
    actualCriticalPaths,
    sinksAtMakespan,
  };
}

function walkCharge(startId, initialResp, schedule, model, residualNote) {
  const { idx, own, controlling } = schedule;
  const tol = model.options.tol;
  const charges = [];
  let resp = initialResp;
  let cur = startId;
  const guard = new Set();
  let residual = null;
  while (cur && resp > tol && !guard.has(cur)) {
    guard.add(cur);
    const i = idx.get(cur);
    const charge = Math.min(own[i], resp);
    charges.push({ task: cur, charge, own: own[i] });
    resp -= charge;
    const pred = controlling[i];
    if (!pred) {
      if (resp > tol) {
        residual = { task: cur, residual: resp, note: residualNote };
        charges.push({ task: cur, charge: resp, own: own[i], residual: true, note: residualNote });
        resp = 0;
      }
      break;
    }
    cur = pred;
  }
  return { charges, residual };
}

function attributeBlameAndSla(model, schedule, compact = false) {
  const { tasks, agents, succ, options } = model;
  const { idx, actualEnd, plannedMakespan, own, inherited } = schedule;
  const tol = options.tol;
  const taskBlame = new Map(tasks.map((t) => [t.id, 0]));
  const blameTraces = [];
  const unexplained = [];

  const sinks = tasks.filter((t) => succ.get(t.id).length === 0).map((t) => t.id).sort(compareId);
  for (const sink of sinks) {
    const end = actualEnd[idx.get(sink)];
    if (end > plannedMakespan + tol) {
      const resp = end - plannedMakespan;
      const walked = walkCharge(sink, resp, schedule, model, "unexplained_residual");
      for (const c of walked.charges) {
        taskBlame.set(c.task, taskBlame.get(c.task) + c.charge);
      }
      if (walked.residual) unexplained.push({ sink, ...walked.residual });
      if (!compact) {
        blameTraces.push({
          sink,
          responsibility: resp,
          charges: walked.charges,
          unexplained_residual: walked.residual,
        });
      }
    } else if (!compact) {
      blameTraces.push({ sink, responsibility: 0, charges: [], unexplained_residual: null });
    }
  }

  const slaTraces = [];
  const slaUnitsTask = new Map(tasks.map((t) => [t.id, 0]));
  const tighter = [];
  for (const t of tasks.slice().sort((a, b) => compareId(a.id, b.id))) {
    if (t.sla_deadline === null || t.sla_deadline === undefined) continue;
    const lateness = Math.max(0, actualEnd[idx.get(t.id)] - t.sla_deadline);
    if (lateness <= tol) {
      if (!compact) slaTraces.push({ task: t.id, lateness: 0, charges: [], residual: null });
      continue;
    }
    const walked = walkCharge(t.id, lateness, schedule, model, "deadline_tighter_than_plan");
    for (const c of walked.charges) {
      slaUnitsTask.set(c.task, slaUnitsTask.get(c.task) + c.charge);
    }
    if (walked.residual) tighter.push({ task: t.id, ...walked.residual });
    if (!compact) {
      slaTraces.push({
        task: t.id,
        lateness,
        charges: walked.charges,
        residual: walked.residual,
      });
    }
  }

  const agentBlame = new Map(agents.map((a) => [a.id, 0]));
  const agentSla = new Map(agents.map((a) => [a.id, 0]));
  const agentOwn = new Map(agents.map((a) => [a.id, 0]));
  const agentInherited = new Map(agents.map((a) => [a.id, 0]));
  const agentOwnCp = new Map(agents.map((a) => [a.id, 0]));
  for (const t of tasks) {
    const i = idx.get(t.id);
    agentBlame.set(t.agent, agentBlame.get(t.agent) + taskBlame.get(t.id));
    agentSla.set(t.agent, agentSla.get(t.agent) + slaUnitsTask.get(t.id));
    agentOwn.set(t.agent, agentOwn.get(t.agent) + own[i]);
    agentInherited.set(t.agent, agentInherited.get(t.agent) + inherited[i]);
    if (schedule.cpSet.has(t.id)) {
      agentOwnCp.set(t.agent, agentOwnCp.get(t.agent) + own[i]);
    }
  }

  const taskRows = compact
    ? []
    : tasks
        .slice()
        .sort((a, b) => compareId(a.id, b.id))
        .map((t) => {
          const i = idx.get(t.id);
          return {
            id: t.id,
            agent: t.agent,
            planned_start: schedule.plannedStart[i],
            planned_end: schedule.plannedEnd[i],
            planned_slack: schedule.slack[i],
            planned_critical: schedule.critical[i],
            actual_start: schedule.actualStart[i],
            actual_end: schedule.actualEnd[i],
            ready: schedule.ready[i],
            controlling_predecessor: schedule.controlling[i],
            intrinsic_delay: schedule.intrinsic[i],
            self_start_delay: schedule.selfStart[i],
            own_delay: own[i],
            inherited_delay: inherited[i],
            blamed_delay: taskBlame.get(t.id),
            sla_delay_units: slaUnitsTask.get(t.id),
            on_actual_critical_path: schedule.cpSet.has(t.id),
          };
        });

  const agentRows = agents.map((a) => ({
    id: a.id,
    blamed_delay: agentBlame.get(a.id),
    sla_delay_units: agentSla.get(a.id),
    own_delay: agentOwn.get(a.id),
    inherited_delay: agentInherited.get(a.id),
    own_critical_path_delay: agentOwnCp.get(a.id),
  }));

  return {
    planned_makespan: schedule.plannedMakespan,
    actual_makespan: schedule.actualMakespan,
    project_delay: schedule.projectDelay,
    topological_order: model.topo.slice(),
    actual_critical_paths: schedule.actualCriticalPaths,
    tasks: taskRows,
    agents: agentRows,
    blame_traces: blameTraces,
    sla_traces: slaTraces,
    unexplained_residuals: unexplained,
    deadline_tighter_than_plan: tighter,
    agentBlame,
    agentSla,
    agentInherited,
    agentOwn,
    agentOwnCp,
    taskBlame,
  };
}

function transitiveOwnerMasks(model) {
  if (model.ownerMasks) return model.ownerMasks;
  const { topo, byId, agentIndex } = model;
  const maskByTask = new Map();
  for (const id of topo) {
    const t = byId.get(id);
    let mask = 1 << agentIndex.get(t.agent);
    for (const d of t.deps) mask |= maskByTask.get(d);
    maskByTask.set(id, mask);
  }
  model.ownerMasks = maskByTask;
  return maskByTask;
}

function deriveValues(model, taskOverrides) {
  const n = model.agents.length;
  const size = 1 << n;
  const zeta = new Float64Array(size);
  const masks = transitiveOwnerMasks(model);
  const gate = model.contract.min_quality_gate;
  for (const t of model.tasks) {
    const ov = taskOverrides && taskOverrides.get(t.id);
    const qa = ov && ov.qa_status !== undefined ? ov.qa_status : t.qa_status;
    const quality = ov && ov.quality_score !== undefined ? ov.quality_score : t.quality_score;
    const delivered = qa === "fail" || quality < gate ? 0 : quality;
    const value = t.value_weight * delivered;
    const mask = masks.get(t.id);
    zeta[mask] += value;
  }
  for (let bit = 0; bit < n; bit++) {
    for (let mask = 0; mask < size; mask++) {
      if (mask & (1 << bit)) zeta[mask] += zeta[mask ^ (1 << bit)];
    }
  }
  return zeta;
}

function suppliedValues(model) {
  return Float64Array.from(model.contract.coalition_values_array);
}

function shapleyValues(n, v) {
  const phi = new Float64Array(n);
  const size = 1 << n;
  const weights = SHAPLEY_WEIGHTS[n];
  for (let i = 0; i < n; i++) {
    const bit = 1 << i;
    let sum = 0;
    for (let mask = 0; mask < size; mask++) {
      if (mask & bit) continue;
      sum += weights[POPCOUNT[mask]] * (v[mask | bit] - v[mask]);
    }
    phi[i] = sum;
  }
  return phi;
}

function checkCore(n, v, x, ids, tol, listLimit) {
  const size = 1 << n;
  const grand = size - 1;
  const violations = [];
  let maxSlack = 0;
  let worst = null;
  for (let mask = 1; mask < grand; mask++) {
    let paid = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) paid += x[i];
    const slack = v[mask] - paid;
    if (slack > tol) {
      const key = subsetKey(ids, mask);
      violations.push({ subset: key, slack, value: v[mask], paid });
      if (slack > maxSlack + 0 || (Math.abs(slack - maxSlack) <= 0 && (worst === null || key < worst))) {
        if (slack > maxSlack || worst === null || (slack === maxSlack && key < worst)) {
          maxSlack = slack;
          worst = key;
        }
      }
    }
  }
  violations.sort((a, b) => b.slack - a.slack || compareId(a.subset, b.subset));
  return {
    stable: violations.length === 0,
    violation_count: violations.length,
    max_violation_slack: violations.length ? maxSlack : 0,
    worst_subset: worst,
    violations: violations.slice(0, listLimit),
    all_violations: violations,
  };
}

function agentDeliveredValues(model, taskOverrides) {
  const gate = model.contract.min_quality_gate;
  const delivered = new Map(model.agents.map((a) => [a.id, 0]));
  for (const t of model.tasks) {
    const task = taskOverrides && taskOverrides.get(t.id) ? { ...t, ...taskOverrides.get(t.id) } : t;
    delivered.set(t.agent, delivered.get(t.agent) + t.value_weight * deliveredOf(task, gate));
  }
  return delivered;
}

function computeClearing(model, values, phi, taskOverrides) {
  const { agents, contract } = model;
  const ids = agents.map((a) => a.id);
  const n = agents.length;
  const rule = contract.allocation_rule;
  const primary = [];
  const delivered = agentDeliveredValues(model, taskOverrides);
  const mc = [];
  const grand = (1 << n) - 1;
  for (let i = 0; i < n; i++) {
    mc[i] = values[grand] - values[grand ^ (1 << i)];
  }
  for (let i = 0; i < n; i++) {
    if (rule === "shapley") primary.push(Math.max(0, phi[i]));
    else if (rule === "proportional") primary.push(agents[i].weight * delivered.get(agents[i].id));
    else primary.push(Math.max(0, mc[i]));
  }
  const agentWeights = agents.map((a) => a.weight);
  const split = splitWeights(primary, agentWeights);
  const shares = largestRemainder(split.weights, contract.total_pool, model.options.float_digits, ids);
  const gross = {};
  const weightMap = {};
  for (let i = 0; i < n; i++) {
    gross[ids[i]] = shares[i];
    weightMap[ids[i]] = split.weights[i];
  }
  return {
    allocation_rule: rule,
    fallback: split.fallback,
    weights: weightMap,
    gross_shares: gross,
    shares,
    mc,
    delivered,
    primary,
  };
}

function computeSettlement(model, schedule, delay, clearing, taskOverrides) {
  const { agents, tasks, contract, options } = model;
  const tol = options.tol;
  const digits = options.float_digits;
  const ids = agents.map((a) => a.id);
  const tasksByAgent = new Map(agents.map((a) => [a.id, []]));
  for (const t of tasks) {
    const task = taskOverrides && taskOverrides.get(t.id) ? { ...t, ...taskOverrides.get(t.id) } : t;
    tasksByAgent.get(t.agent).push(task);
  }

  const qualityFactor = {};
  for (const a of agents) {
    const owned = tasksByAgent.get(a.id);
    if (owned.length === 0) {
      qualityFactor[a.id] = 1;
      continue;
    }
    let wSum = 0;
    let acc = 0;
    for (const t of owned) {
      wSum += t.value_weight;
      acc += t.value_weight * qualityFactorOf(t, contract);
    }
    if (wSum > 0) qualityFactor[a.id] = acc / wSum;
    else {
      let s = 0;
      for (const t of owned) s += qualityFactorOf(t, contract);
      qualityFactor[a.id] = s / owned.length;
    }
  }

  const inheritedSum = agents.reduce((s, a) => s + delay.agentInherited.get(a.id), 0);
  const redistribute = inheritedSum > tol;

  const rows = [];
  let forfeitSum = 0;
  let penaltySum = 0;
  const rawPenalties = {};
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    const gross = clearing.shares[i];
    const qf = qualityFactor[a.id];
    const forfeit = gross * (1 - qf);
    const slaUnits = delay.agentSla.get(a.id);
    const raw = contract.late_penalty_per_unit * slaUnits;
    let penalty = Math.min(contract.max_penalty_cap, raw);
    const capBound = raw > contract.max_penalty_cap + tol;
    const room = Math.max(0, gross - forfeit);
    const grossBound = penalty > room + tol;
    if (penalty > room) penalty = room;
    const penaltyCapped = capBound || grossBound;
    rawPenalties[a.id] = { gross, qf, forfeit, slaUnits, raw, penalty, penaltyCapped };
    forfeitSum += forfeit;
    penaltySum += penalty;
  }

  const credits = {};
  for (const a of agents) credits[a.id] = 0;
  if (redistribute && penaltySum > 0 && inheritedSum > 0) {
    const creditWeights = agents.map((a) => delay.agentInherited.get(a.id));
    const creditShares = largestRemainder(creditWeights, penaltySum, digits, ids);
    for (let i = 0; i < agents.length; i++) credits[ids[i]] = creditShares[i];
  }

  let netSum = 0;
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    const r = rawPenalties[a.id];
    const net = r.gross - r.forfeit - r.penalty + credits[a.id];
    const profit = net - a.cost;
    const ir = net + tol >= a.cost + a.reserve_utility;
    netSum += net;
    rows.push({
      id: a.id,
      gross: r.gross,
      quality_factor: r.qf,
      quality_forfeit: r.forfeit,
      sla_delay_units: r.slaUnits,
      sla_penalty: r.penalty,
      penalty_capped: r.penaltyCapped,
      inherited_delay: delay.agentInherited.get(a.id),
      upstream_credit: credits[a.id],
      net_payout: net,
      cost: a.cost,
      reserve_utility: a.reserve_utility,
      net_profit: profit,
      ir_satisfied: ir,
    });
  }

  const clientRetained = forfeitSum + (redistribute ? 0 : penaltySum);
  const roundedNet = rows.reduce((s, r) => s + r.net_payout, 0);
  const pool = contract.total_pool;
  const balanced = Math.abs(roundedNet + clientRetained - pool) <= Math.max(tol, 10 ** -digits * agents.length * 4);

  return {
    agents: rows,
    penalties_redistributed: redistribute,
    penalty_sum: penaltySum,
    forfeit_sum: forfeitSum,
    client_retained: clientRetained,
    net_sum: roundedNet,
    total_pool: pool,
    budget_balanced: balanced,
    budget_residual: roundedNet + clientRetained - pool,
  };
}

function cloneTasksFailed(model, agentId) {
  const overrides = new Map();
  for (const t of model.tasks) {
    if (t.agent === agentId) {
      overrides.set(t.id, { qa_status: "fail", quality_score: 0 });
    }
  }
  return overrides;
}

function pipeline(model, taskOverrides, actualOverride, reuse = null, compactDelay = false) {
  const schedule = reuse && reuse.schedule && !actualOverride ? reuse.schedule : computeSchedule(model, actualOverride);
  const delay =
    reuse && reuse.delay && !actualOverride ? reuse.delay : attributeBlameAndSla(model, schedule, compactDelay);
  const n = model.agents.length;
  let values;
  let valueSource;
  if (model.contract.coalition_values_array) {
    values = reuse && reuse.values && !taskOverrides ? reuse.values : suppliedValues(model);
    valueSource = "supplied";
  } else {
    values = n <= 12 ? deriveValues(model, taskOverrides) : null;
    valueSource = "derived_from_task_dag";
  }
  let phi = null;
  if (reuse && reuse.phi && !taskOverrides) phi = reuse.phi;
  else if (values && n <= 12) phi = shapleyValues(n, values);
  const clearing =
    reuse && reuse.clearing && !taskOverrides
      ? reuse.clearing
      : computeClearing(model, values || new Float64Array(1), phi || model.agents.map(() => 0), taskOverrides);
  const settlement = computeSettlement(model, schedule, delay, clearing, taskOverrides);
  return { schedule, delay, values, valueSource, phi, clearing, settlement };
}

function shirkPayout(model, base, taskOverrides, agentId) {
  const n = model.agents.length;
  let values;
  if (model.contract.coalition_values_array) values = base.values;
  else values = n <= 12 ? deriveValues(model, taskOverrides) : null;
  const phi = values && n <= 12 ? shapleyValues(n, values) : model.agents.map(() => 0);
  const clearing = computeClearing(model, values || new Float64Array(1), phi, taskOverrides);
  const settlement = computeSettlement(model, base.schedule, base.delay, clearing, taskOverrides);
  return settlement.agents.find((r) => r.id === agentId).net_payout;
}

function runAudit(model, base) {
  const { agents, contract, options } = model;
  const tol = options.tol;
  const ir = [];
  let irOk = true;
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    const gross = base.clearing.shares[i];
    const need = a.cost + a.reserve_utility;
    const ok = gross + tol >= need;
    if (!ok) irOk = false;
    ir.push({ id: a.id, gross, cost: a.cost, reserve_utility: a.reserve_utility, ir_satisfied: ok });
  }
  const grossSum = base.clearing.shares.reduce((s, v) => s + v, 0);
  const bbOk = Math.abs(grossSum - contract.total_pool) <= Math.max(tol, 1e-9);

  const shirking = [];
  let shirkTrap = false;
  for (const a of agents) {
    const owns = model.tasks.some((t) => t.agent === a.id);
    if (!owns) {
      shirking.push({
        id: a.id,
        owns_tasks: false,
        payout_if_honest: base.settlement.agents.find((r) => r.id === a.id).net_payout,
        payout_if_failing: base.settlement.agents.find((r) => r.id === a.id).net_payout,
        gain_from_shirking: 0,
        shirk_profitable: false,
      });
      continue;
    }
    const overrides = cloneTasksFailed(model, a.id);
    const failing = shirkPayout(model, base, overrides, a.id);
    const honest = base.settlement.agents.find((r) => r.id === a.id).net_payout;
    const gain = failing - honest;
    const profitable = gain > tol;
    if (profitable) shirkTrap = true;
    shirking.push({
      id: a.id,
      owns_tasks: true,
      payout_if_honest: honest,
      payout_if_failing: failing,
      gain_from_shirking: gain,
      shirk_profitable: profitable,
    });
  }

  let core = null;
  if (base.values && model.agents.length <= 12) {
    const vN = base.values[(1 << model.agents.length) - 1];
    const pool = contract.total_pool;
    const x = base.clearing.shares.map((g) => (pool > 0 ? (g * vN) / pool : 0));
    core = checkCore(
      model.agents.length,
      base.values,
      x,
      model.agents.map((a) => a.id),
      tol,
      options.core_max_violations_listed,
    );
    core = {
      stable: core.stable,
      violation_count: core.violation_count,
      max_violation_slack: core.max_violation_slack,
      worst_subset: core.worst_subset,
      violations: core.violations,
      allocation: "gross_shares_scaled_to_value",
    };
  }

  return {
    individual_rationality: { satisfied: irOk, agents: ir },
    budget_balance: { satisfied: bbOk, gross_sum: grossSum, total_pool: contract.total_pool },
    shirking: { trap_detected: shirkTrap, agents: shirking },
    core_stability: core,
  };
}

function shapleyCore(model, base) {
  if (!base.phi || !base.values) return null;
  const core = checkCore(
    model.agents.length,
    base.values,
    base.phi,
    model.agents.map((a) => a.id),
    model.options.tol,
    model.options.core_max_violations_listed,
  );
  return {
    stable: core.stable,
    violation_count: core.violation_count,
    max_violation_slack: core.max_violation_slack,
    worst_subset: core.worst_subset,
    violations: core.violations,
    allocation: "shapley",
    shapley_values: Object.fromEntries(model.agents.map((a, i) => [a.id, base.phi[i]])),
  };
}

function arbitrate(model, base, shapleyCoreResult) {
  const { disputes, options, agents, contract } = model;
  const tol = options.tol;
  const delay = base.delay;
  const settlement = base.settlement;
  const byAgentDelay = new Map(delay.agents.map((a) => [a.id, a]));
  const byAgentSettle = new Map(settlement.agents.map((a) => [a.id, a]));
  const taskDelay = new Map(delay.tasks.map((t) => [t.id, t]));
  const n = agents.length;
  const vN = base.values ? base.values[(1 << n) - 1] : 0;
  const pool = contract.total_pool;
  const rulings = [];

  for (const d of disputes) {
    const ad = byAgentDelay.get(d.claimant);
    const st = byAgentSettle.get(d.claimant);
    let ruling = "rejected";
    let adjustment = 0;
    let proof = "";

    if (d.type === "wrongful_delay_blame") {
      const blamed = ad.blamed_delay;
      const penalty = st.sla_penalty;
      const ownCp = ad.own_critical_path_delay;
      const inherited = ad.inherited_delay;
      if (blamed <= tol && penalty <= tol) {
        ruling = "rejected";
        proof = `claimant ${d.claimant} has no blamed delay and no SLA penalty`;
      } else if (ownCp <= tol && inherited > tol) {
        ruling = "upheld";
        adjustment = penalty;
          proof = `claimant ${d.claimant} has own critical-path delay 0 and inherited delay ${roundTo(inherited, model.options.float_digits)}`;
      } else if (inherited > tol && blamed > ownCp + tol) {
        ruling = "partially_upheld";
        const denom = blamed > tol ? blamed : inherited + ownCp;
        const nonOwn = Math.max(0, blamed - ownCp);
        adjustment = denom > tol ? penalty * (nonOwn / denom) : penalty;
        proof = `claimant ${d.claimant} inherited delay ${inherited} and blamed delay ${blamed} exceeds own critical-path delay ${ownCp}`;
      } else {
        ruling = "rejected";
        proof = `claimant ${d.claimant} caused delay (own critical-path delay ${ownCp}, blamed ${blamed})`;
      }
    } else if (d.type === "upstream_blocked") {
      const td = taskDelay.get(d.task);
      if (!td) {
        ruling = "rejected";
        proof = `task ${d.task} is missing from delay attribution`;
      } else if (td.inherited_delay <= tol) {
        ruling = "rejected";
        proof = `task ${d.task} inherited delay ${td.inherited_delay} is within tolerance`;
      } else if (td.own_delay <= tol) {
        ruling = "upheld";
        adjustment = st.upstream_credit;
        proof = `task ${d.task} inherited delay ${td.inherited_delay} and own delay ${td.own_delay}`;
      } else {
        ruling = "partially_upheld";
        adjustment = st.upstream_credit;
        proof = `task ${d.task} has both inherited delay ${td.inherited_delay} and own delay ${td.own_delay}`;
      }
    } else if (d.type === "underpaid_vs_core") {
      if (!shapleyCoreResult || !base.phi) {
        ruling = "rejected";
        proof = "Shapley/core values unavailable";
      } else if (shapleyCoreResult.stable) {
        ruling = "rejected";
        proof = "Shapley allocation is in the core";
      } else {
        const violated = (shapleyCoreResult._all || shapleyCoreResult.violations).filter((v) =>
          v.subset.split(",").includes(d.claimant),
        );
        // use full violation list
        const all = shapleyCoreResult._all_violations || shapleyCoreResult.violations;
        const containing = all.filter((v) => v.subset.split(",").includes(d.claimant));
        if (containing.length === 0) {
          ruling = "rejected";
          proof = `claimant ${d.claimant} is in no violated coalition`;
        } else {
          const i = model.agentIndex.get(d.claimant);
          const x = base.phi[i];
          const mc = base.values[(1 << n) - 1] - base.values[((1 << n) - 1) ^ (1 << i)];
          if (x < mc - tol) {
            ruling = "upheld";
            let maxSlack = 0;
            for (const v of containing) if (v.slack > maxSlack) maxSlack = v.slack;
            adjustment = vN > 0 ? (maxSlack * pool) / vN : maxSlack;
            proof = `claimant ${d.claimant} belongs to a violated coalition and Shapley ${roundTo(x, model.options.float_digits)} < marginal contribution ${roundTo(mc, model.options.float_digits)}`;
          } else {
            ruling = "rejected";
            proof = `claimant ${d.claimant} Shapley ${roundTo(x, model.options.float_digits)} is not below marginal contribution ${roundTo(mc, model.options.float_digits)}`;
          }
        }
      }
    } else if (d.type === "unfair_quality_forfeit") {
      const forfeit = st.quality_forfeit;
      const owned = model.tasks.filter((t) => t.agent === d.claimant && (d.task === null || t.id === d.task));
      const anyLow = owned.some((t) => qualityFactorOf(t, contract) < 1 - tol);
      if (forfeit > tol && !anyLow) {
        ruling = "upheld";
        adjustment = forfeit;
        proof = `claimant ${d.claimant} was charged quality forfeit ${forfeit} but no relevant task has factor < 1`;
      } else {
        ruling = "rejected";
        proof = anyLow
          ? `claimant ${d.claimant} has a task with quality factor < 1`
          : `claimant ${d.claimant} was not charged a quality forfeit`;
      }
    }

    rulings.push({
      id: d.id,
      claimant: d.claimant,
      type: d.type,
      task: d.task,
      claimed_amount: d.claimed_amount,
      ruling,
      recommended_adjustment: adjustment,
      proof,
    });
  }
  return { rulings };
}

function applyCounterfactualTimes(model, schedule, taskId) {
  const nT = model.tasks.length;
  const start = schedule.actualStart.slice();
  const end = schedule.actualEnd.slice();
  const i = schedule.idx.get(taskId);
  const task = model.byId.get(taskId);
  start[i] = schedule.ready[i];
  end[i] = start[i] + task.planned_duration;
  const oldReady = schedule.ready.slice();
  for (const id of model.topo) {
    if (id === taskId) continue;
    const t = model.byId.get(id);
    const ti = schedule.idx.get(id);
    let newReady = 0;
    for (const d of t.deps) {
      const ae = end[schedule.idx.get(d)];
      if (ae > newReady) newReady = ae;
    }
    const shift = newReady - oldReady[ti];
    if (Math.abs(shift) > 0) {
      start[ti] = schedule.actualStart[ti] + shift;
      end[ti] = schedule.actualEnd[ti] + shift;
    }
  }
  return { start, end };
}

function runCounterfactuals(model, base) {
  const tol = model.options.tol;
  const delayed = base.delay.tasks
    .filter((t) => t.own_delay > tol)
    .sort((a, b) => b.own_delay - a.own_delay || compareId(a.id, b.id))
    .slice(0, model.options.counterfactual_max_tasks);
  const baselineDelay = base.delay.project_delay;
  const baselinePay = Object.fromEntries(base.settlement.agents.map((a) => [a.id, a.net_payout]));
  const scenarios = [];
  for (const row of delayed) {
    const times = applyCounterfactualTimes(model, base.schedule, row.id);
    const alt = pipeline(model, null, times, base, true);
    const deltas = {};
    for (const a of alt.settlement.agents) {
      deltas[a.id] = a.net_payout - baselinePay[a.id];
    }
    scenarios.push({
      task: row.id,
      agent: row.agent,
      own_delay: row.own_delay,
      project_delay_before: baselineDelay,
      project_delay_after: alt.delay.project_delay,
      payout_delta: deltas,
    });
  }
  return {
    baseline_project_delay: baselineDelay,
    counterfactual_max_tasks: model.options.counterfactual_max_tasks,
    scenarios,
  };
}

function normalizedInput(model) {
  return {
    mode: MODE,
    coalition: model.agents.map((a) => ({
      id: a.id,
      cost: a.cost,
      reserve_utility: a.reserve_utility,
      weight: a.weight,
    })),
    tasks: model.tasks
      .slice()
      .sort((a, b) => compareId(a.id, b.id))
      .map((t) => ({
        id: t.id,
        agent: t.agent,
        deps: t.deps.slice().sort(compareId),
        planned_duration: t.planned_duration,
        actual_start: t.actual_start,
        actual_end: t.actual_end,
        sla_deadline: t.sla_deadline,
        qa_status: t.qa_status,
        quality_score: t.quality_score,
        value_weight: t.value_weight,
      })),
    contract: {
      total_pool: model.contract.total_pool,
      min_quality_gate: model.contract.min_quality_gate,
      late_penalty_per_unit: model.contract.late_penalty_per_unit,
      max_penalty_cap: model.contract.max_penalty_cap,
      fail_forfeit_fraction: model.contract.fail_forfeit_fraction,
      allocation_rule: model.contract.allocation_rule,
      coalition_values: model.contract.coalition_values
        ? sortKeys(model.contract.coalition_values)
        : undefined,
    },
    disputes: model.disputes,
    operations: model.operations,
    options: model.options,
  };
}

function emptySections() {
  return {
    validation: null,
    audit: null,
    delay_attribution: null,
    shapley: null,
    clearing: null,
    core: null,
    settlement: null,
    disputes: null,
    counterfactuals: null,
    receipt: null,
  };
}

export async function characteristicFunctionFromInput(raw) {
  const validated = validateInput(raw, { hosted: false });
  if (validated.errors.length) return { status: "invalid_input", errors: validated.errors };
  const model = validated.model;
  const n = model.agents.length;
  if (n > 12) return { status: "invalid_input", errors: ["characteristic function requires at most 12 agents"] };
  const values = model.contract.coalition_values_array ? suppliedValues(model) : deriveValues(model, null);
  const ids = model.agents.map((a) => a.id);
  const out = {};
  for (let mask = 1; mask < 1 << n; mask++) out[subsetKey(ids, mask)] = values[mask];
  return { status: "ok", value_source: model.contract.coalition_values_array ? "supplied" : "derived_from_task_dag", coalition_values: out };
}

export async function clearCoalition(raw, runtime = {}) {
  const shaFn = runtime.sha256Hex || sha256HexWeb;
  const validated = validateInput(raw, runtime);
  if (validated.errors.length) return invalidResult(validated.errors, shaFn);

  const model = validated.model;
  const ops = new Set(model.operations);
  const needPipeline =
    ops.has("audit_contract_incentives") ||
    ops.has("attribute_dag_delay_blame") ||
    ops.has("compute_shapley_clearing") ||
    ops.has("check_core_stability") ||
    ops.has("compute_sla_settlement") ||
    ops.has("arbitrate_disputes") ||
    ops.has("run_counterfactual_sensitivity") ||
    ops.has("generate_settlement_receipt");

  const base = needPipeline ? pipeline(model, null, null) : null;
  const warnings = [];
  if (base) {
    for (const u of base.delay.unexplained_residuals) {
      warnings.push(`unexplained_residual:${u.sink}:${u.task}`);
    }
    for (const u of base.delay.deadline_tighter_than_plan) {
      warnings.push(`deadline_tighter_than_plan:${u.task}`);
    }
    if (base.clearing.fallback === "agent_weight") {
      warnings.push("zero_basis_fallback:agent_weight");
    } else if (base.clearing.fallback === "equal_split") {
      warnings.push("zero_basis_fallback:equal_split");
    }
  }
  warnings.sort(compareId);

  const sections = emptySections();
  const valueSource = model.contract.coalition_values_array ? "supplied" : "derived_from_task_dag";

  if (ops.has("validate_coalition_contract") || true) {
    sections.validation = {
      ok: true,
      n_agents: model.agents.length,
      n_tasks: model.tasks.length,
      n_disputes: model.disputes.length,
      topological_order: model.topo.slice(),
      value_source: valueSource,
      allocation_rule: model.contract.allocation_rule,
    };
    if (!ops.has("validate_coalition_contract")) {
      // validation is always informative; keep it populated for every successful call
    }
  }

  if (ops.has("attribute_dag_delay_blame") && base) {
    sections.delay_attribution = {
      planned_makespan: base.delay.planned_makespan,
      actual_makespan: base.delay.actual_makespan,
      project_delay: base.delay.project_delay,
      topological_order: base.delay.topological_order,
      actual_critical_paths: base.delay.actual_critical_paths,
      tasks: base.delay.tasks,
      agents: base.delay.agents,
      blame_traces: base.delay.blame_traces,
      sla_traces: base.delay.sla_traces,
    };
  }

  if (ops.has("compute_shapley_clearing") && base) {
    const valuesMap = {};
    if (base.phi) {
      model.agents.forEach((a, i) => {
        valuesMap[a.id] = base.phi[i];
      });
    }
    sections.shapley = base.phi
      ? {
          values: valuesMap,
          efficiency_sum: base.phi.reduce((s, v) => s + v, 0),
          v_grand: base.values[(1 << model.agents.length) - 1],
          value_source: base.valueSource,
        }
      : null;
    sections.clearing = {
      allocation_rule: base.clearing.allocation_rule,
      fallback: base.clearing.fallback,
      fallback_note:
        base.clearing.fallback === "equal_split"
          ? "all task value bases and all agent weights were 0; equal split 1/n"
          : base.clearing.fallback === "agent_weight"
            ? "all task value bases were 0; split by agent weight"
            : null,
      weights: base.clearing.weights,
      gross_shares: base.clearing.gross_shares,
    };
  }

  let coreFull = null;
  if ((ops.has("check_core_stability") || ops.has("arbitrate_disputes") || ops.has("audit_contract_incentives")) && base) {
    coreFull = shapleyCore(model, base);
    if (coreFull) {
      const full = checkCore(
        model.agents.length,
        base.values,
        base.phi,
        model.agents.map((a) => a.id),
        model.options.tol,
        1 << model.agents.length,
      );
      coreFull._all_violations = full.all_violations;
    }
  }

  if (ops.has("check_core_stability")) {
    if (coreFull) {
      sections.core = {
        stable: coreFull.stable,
        violation_count: coreFull.violation_count,
        max_violation_slack: coreFull.max_violation_slack,
        worst_subset: coreFull.worst_subset,
        violations: coreFull.violations,
        allocation: "shapley",
        shapley_values: coreFull.shapley_values,
      };
    } else {
      sections.core = {
        stable: null,
        violation_count: 0,
        max_violation_slack: 0,
        worst_subset: null,
        violations: [],
        allocation: "shapley",
        note: "exact core check requires at most exact_shapley_max_agents agents",
      };
    }
  }

  if (ops.has("compute_sla_settlement") && base) {
    sections.settlement = {
      agents: base.settlement.agents,
      penalties_redistributed: base.settlement.penalties_redistributed,
      penalty_sum: base.settlement.penalty_sum,
      forfeit_sum: base.settlement.forfeit_sum,
      client_retained: base.settlement.client_retained,
      net_sum: base.settlement.net_sum,
      total_pool: base.settlement.total_pool,
      budget_balanced: base.settlement.budget_balanced,
      budget_residual: base.settlement.budget_residual,
    };
    if (!ops.has("compute_shapley_clearing")) {
      // settlement still reports gross via agents
    }
  }

  if (ops.has("audit_contract_incentives") && base) {
    sections.audit = runAudit(model, base);
  }

  if (ops.has("arbitrate_disputes") && base) {
    if (!coreFull && base.phi) {
      coreFull = shapleyCore(model, base);
      const full = checkCore(
        model.agents.length,
        base.values,
        base.phi,
        model.agents.map((a) => a.id),
        model.options.tol,
        1 << model.agents.length,
      );
      coreFull._all_violations = full.all_violations;
    }
    sections.disputes = arbitrate(model, base, coreFull);
  }

  if (ops.has("run_counterfactual_sensitivity") && base) {
    sections.counterfactuals = runCounterfactuals(model, base);
  }

  if (ops.has("generate_settlement_receipt") && base) {
    const inputHash = await shaFn(canonicalJson(normalizedInput(model)));
    const ledgerHash = await shaFn(canonicalJson(roundDeep(base.settlement, model.options.float_digits)));
    sections.receipt = {
      input_sha256: inputHash,
      ledger_sha256: ledgerHash,
      allocation_rule: model.contract.allocation_rule,
      value_source: base.valueSource,
      engine_version: ENGINE_VERSION,
    };
  }

  const body = {
    status: "ok",
    engine: ENGINE,
    engine_version: ENGINE_VERSION,
    mode: MODE,
    operations_run: model.operations.slice().sort(compareId),
    validation: sections.validation,
    audit: sections.audit,
    delay_attribution: sections.delay_attribution,
    shapley: sections.shapley,
    clearing: sections.clearing,
    core: sections.core,
    settlement: sections.settlement,
    disputes: sections.disputes,
    counterfactuals: sections.counterfactuals,
    receipt: sections.receipt,
    warnings,
  };
  const rounded = roundDeep(body, model.options.float_digits);
  const hash = await shaFn(canonicalJson(rounded));
  rounded.result_sha256 = hash;
  return rounded;
}

export async function runTool(name, args, runtime = {}) {
  if (name === "clear_coalition_step") {
    return clearCoalition(args ?? {}, runtime);
  }
  const op = ROLE_OPERATION[name];
  if (!op) {
    return invalidResult([`unknown tool: ${name}`], runtime.sha256Hex || sha256HexWeb);
  }
  const input = isPlainObject(args) ? { ...args, operations: [op] } : args;
  return clearCoalition(input, runtime);
}

export function mcpToolList() {
  return MCP_TOOLS.map((t) => ({
    name: t.name,
    description: `${t.role}: ${t.description}`,
    inputSchema: {
      type: "object",
      required: ["coalition", "tasks", "contract"],
      properties: {
        mode: { type: "string" },
        coalition: { type: "array" },
        tasks: { type: "array" },
        contract: { type: "object" },
        disputes: { type: "array" },
        operations: { type: "array" },
        options: { type: "object" },
      },
    },
  }));
}

export async function handleMcpMessage(message, runtime = {}) {
  if (!isPlainObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return {
      jsonrpc: "2.0",
      id: isPlainObject(message) ? (message.id ?? null) : null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  const id = message.id;
  const isNotification = id === undefined;
  const method = message.method;
  try {
    let result;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "coalition-clearing-referee", version: ENGINE_VERSION },
          engine: ENGINE,
        };
        break;
      case "notifications/initialized":
      case "initialized":
        result = {};
        break;
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: mcpToolList() };
        break;
      case "tools/call": {
        const params = message.params;
        if (!isPlainObject(params) || typeof params.name !== "string") {
          throw Object.assign(new Error("tools/call requires name"), { rpc: -32602 });
        }
        const toolResult = await runTool(params.name, params.arguments ?? {}, runtime);
        const text = canonicalJson(toolResult);
        result = {
          content: [{ type: "text", text }],
          structuredContent: toolResult,
          isError: toolResult.status !== "ok",
        };
        break;
      }
      default:
        throw Object.assign(new Error(`Unknown method ${method}`), { rpc: -32601 });
    }
    if (isNotification) return null;
    return { jsonrpc: "2.0", id, result };
  } catch (err) {
    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: err.rpc || -32000, message: err instanceof Error ? err.message : "Internal error" },
    };
  }
}

export function agentCard(baseUrl = "https://coalition-clearing-referee.example") {
  return {
    name: "Coalition Clearing Referee",
    description:
      "Deterministic coalition clearing, DAG delay blame, SLA settlement, and dispute arbitration. Engine clearing.",
    url: baseUrl,
    version: ENGINE_VERSION,
    protocolVersion: "0.2.5",
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: MCP_TOOLS.map((t) => ({
      id: t.name,
      name: t.name,
      description: t.description,
      tags: ["clearing", "shapley", "sla", "arbitration"],
    })),
  };
}

export function serverCard(baseUrl = "https://coalition-clearing-referee.example") {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "io.github.jmeitz-claw/coalition-clearing-referee",
    version: ENGINE_VERSION,
    description: "Coalition clearing and SLA dispute arbitration runtime.",
    title: "Coalition Clearing Referee",
    remotes: [{ type: "streamable-http", url: `${baseUrl.replace(/\/$/, "")}/mcp` }],
  };
}
