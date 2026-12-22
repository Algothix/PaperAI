/**
 * Dependency loader for zod, mathjs, and fuzzball.
 * Always loads the real npm packages when installed (production / after `npm install`).
 * Falls back to minimal, safe pure-JS implementations ONLY on ERR_MODULE_NOT_FOUND
 * so local tests can run on hosts without npm installed.
 */

function isModuleNotFound(err, pkgName) {
  if (!err) return false;
  if (err.code === "ERR_MODULE_NOT_FOUND" || err.code === "MODULE_NOT_FOUND") {
    return !pkgName || String(err.message || "").includes(pkgName);
  }
  return false;
}

// ── 1. Safe recursive-descent math expression evaluator (NO eval / NO new Function) ────────
function fallbackEvaluateMath(expr) {
  const input = String(expr ?? "").trim();
  if (!input || input.length > 160) {
    throw new Error("Invalid numeric expression");
  }

  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = "";
      let dotCount = 0;
      while (i < input.length && /[0-9.]/.test(input[i])) {
        if (input[i] === ".") dotCount += 1;
        if (dotCount > 1) throw new Error("Malformed number");
        numStr += input[i++];
      }
      if (i < input.length && (input[i] === "e" || input[i] === "E")) {
        numStr += input[i++];
        if (i < input.length && (input[i] === "+" || input[i] === "-")) {
          numStr += input[i++];
        }
        let expDigits = 0;
        while (i < input.length && /[0-9]/.test(input[i])) {
          numStr += input[i++];
          expDigits += 1;
        }
        if (expDigits === 0) throw new Error("Malformed exponent");
      }
      const val = Number(numStr);
      if (!Number.isFinite(val)) throw new Error("Non-finite number");
      tokens.push({ type: "num", value: val });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = "";
      while (i < input.length && /[A-Za-z0-9_]/.test(input[i])) {
        ident += input[i++];
      }
      tokens.push({ type: "id", value: ident.toLowerCase() });
      continue;
    }
    if ("+-*/^(),".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error(`Unsupported character in expression: ${ch}`);
  }

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++] || null;

  const CONSTANTS = {
    pi: Math.PI,
    e: Math.E,
  };

  const FUNCS = {
    sqrt: (a) => Math.sqrt(a),
    abs: (a) => Math.abs(a),
    sin: (a) => Math.sin(a),
    cos: (a) => Math.cos(a),
    tan: (a) => Math.tan(a),
    asin: (a) => Math.asin(a),
    acos: (a) => Math.acos(a),
    atan: (a) => Math.atan(a),
    log: (a, base) => (base !== undefined ? Math.log(a) / Math.log(base) : Math.log(a)),
    log10: (a) => Math.log10(a),
    ln: (a) => Math.log(a),
    exp: (a) => Math.exp(a),
    floor: (a) => Math.floor(a),
    ceil: (a) => Math.ceil(a),
    round: (a) => Math.round(a),
  };

  function parseExpression() {
    let left = parseTerm();
    while (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseTerm() {
    let left = parseUnary();
    while (peek()?.type === "op" && (peek().value === "*" || peek().value === "/")) {
      const op = consume().value;
      const right = parseUnary();
      if (op === "/") {
        if (right === 0) throw new Error("Division by zero");
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === "op" && peek().value === "+") {
      consume();
      return parseUnary();
    }
    if (peek()?.type === "op" && peek().value === "-") {
      consume();
      return -parseUnary();
    }
    return parsePower();
  }

  function parsePower() {
    const base = parsePrimary();
    if (peek()?.type === "op" && peek().value === "^") {
      consume();
      const exp = parseUnary();
      return Math.pow(base, exp);
    }
    return base;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error("Unexpected end of expression");

    if (tok.type === "num") {
      consume();
      return tok.value;
    }

    if (tok.type === "id") {
      consume();
      if (peek()?.type === "op" && peek().value === "(") {
        const fn = FUNCS[tok.value];
        if (!fn) throw new Error(`Unknown function: ${tok.value}`);
        consume(); // '('
        const args = [];
        if (!(peek()?.type === "op" && peek().value === ")")) {
          args.push(parseExpression());
          while (peek()?.type === "op" && peek().value === ",") {
            consume();
            args.push(parseExpression());
          }
        }
        const close = consume();
        if (!close || close.value !== ")") throw new Error("Missing closing parenthesis");
        if (args.length < 1 || args.length > 2) throw new Error("Invalid function arity");
        const out = fn(...args);
        if (!Number.isFinite(out)) throw new Error("Non-finite function result");
        return out;
      }
      if (Object.prototype.hasOwnProperty.call(CONSTANTS, tok.value)) {
        return CONSTANTS[tok.value];
      }
      throw new Error(`Unknown symbol: ${tok.value}`);
    }

    if (tok.type === "op" && tok.value === "(") {
      consume();
      const val = parseExpression();
      const close = consume();
      if (!close || close.value !== ")") throw new Error("Missing closing parenthesis");
      return val;
    }

    throw new Error(`Unexpected token: ${tok.value}`);
  }

  const result = parseExpression();
  if (pos < tokens.length) {
    throw new Error(`Unexpected trailing token: ${tokens[pos].value}`);
  }
  if (!Number.isFinite(result)) {
    throw new Error("Expression did not evaluate to a finite number");
  }
  return result;
}

// ── 2. Exact fuzzball token_set_ratio fallback ──────────────────────────────────────────────
function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function fuzzRatio(a, b) {
  if (a === b) return 100;
  const total = a.length + b.length;
  if (total === 0) return 100;
  const dist = levenshtein(a, b);
  return Math.round(((total - dist) / total) * 100);
}

function normalizeForFuzz(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fallbackTokenSetRatio(s1, s2) {
  const n1 = normalizeForFuzz(s1);
  const n2 = normalizeForFuzz(s2);
  if (!n1 && !n2) return 100;
  if (!n1 || !n2) return 0;

  const set1 = new Set(n1.split(" ").filter(Boolean));
  const set2 = new Set(n2.split(" ").filter(Boolean));

  const intersection = [...set1].filter((t) => set2.has(t)).sort();
  const diff1 = [...set1].filter((t) => !set2.has(t)).sort();
  const diff2 = [...set2].filter((t) => !set1.has(t)).sort();

  const sortedSect = intersection.join(" ");
  const combined1 = [sortedSect, ...diff1].filter(Boolean).join(" ").trim();
  const combined2 = [sortedSect, ...diff2].filter(Boolean).join(" ").trim();

  return Math.max(
    fuzzRatio(sortedSect, combined1),
    fuzzRatio(sortedSect, combined2),
    fuzzRatio(combined1, combined2)
  );
}

// ── 3. Minimal chainable Zod fallback ───────────────────────────────────────────────────────
class FallbackZodError extends Error {
  constructor(issues) {
    super(issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
    this.name = "ZodError";
    this.issues = issues;
  }
  flatten() {
    const fieldErrors = {};
    const formErrors = [];
    for (const issue of this.issues) {
      if (issue.path.length === 0) formErrors.push(issue.message);
      else {
        const key = String(issue.path[0]);
        if (!fieldErrors[key]) fieldErrors[key] = [];
        fieldErrors[key].push(issue.message);
      }
    }
    return { formErrors, fieldErrors };
  }
}

function makeSchema(parseFn, meta = {}) {
  const schema = {
    _def: meta,
    _parse(value, path) {
      return parseFn(value, path);
    },
    safeParse(value) {
      const res = parseFn(value, []);
      if (res.ok) return { success: true, data: res.data };
      return { success: false, error: new FallbackZodError(res.issues) };
    },
    parse(value) {
      const res = schema.safeParse(value);
      if (!res.success) throw res.error;
      return res.data;
    },
    optional() {
      return makeSchema((v, path) => {
        if (v === undefined) return { ok: true, data: undefined };
        return parseFn(v, path);
      }, { ...meta, optional: true });
    },
    nullable() {
      return makeSchema((v, path) => {
        if (v === null) return { ok: true, data: null };
        return parseFn(v, path);
      }, { ...meta, nullable: true });
    },
    default(defVal) {
      return makeSchema((v, path) => {
        const val = v === undefined ? (typeof defVal === "function" ? defVal() : defVal) : v;
        return parseFn(val, path);
      }, { ...meta, hasDefault: true });
    },
    refine(checkFn, message = "Invalid input") {
      return makeSchema((v, path) => {
        const res = parseFn(v, path);
        if (!res.ok) return res;
        if (!checkFn(res.data)) {
          return { ok: false, issues: [{ path, message: typeof message === "string" ? message : message?.message || "Invalid input" }] };
        }
        return res;
      }, meta);
    },
  };
  return schema;
}

function makeStringSchema(checks = []) {
  const base = makeSchema((v, path) => {
    if (typeof v !== "string") return { ok: false, issues: [{ path, message: "Expected string" }] };
    let val = v;
    for (const c of checks) {
      const out = c(val, path);
      if (!out.ok) return out;
      val = out.data;
    }
    return { ok: true, data: val };
  }, { type: "string", checks });

  base.min = (n, msg) =>
    makeStringSchema([
      ...checks,
      (s, path) => (s.length >= n ? { ok: true, data: s } : { ok: false, issues: [{ path, message: msg || `Must be at least ${n} characters` }] }),
    ]);
  base.max = (n, msg) =>
    makeStringSchema([
      ...checks,
      (s, path) => (s.length <= n ? { ok: true, data: s } : { ok: false, issues: [{ path, message: msg || `Must be at most ${n} characters` }] }),
    ]);
  base.trim = () => makeStringSchema([...checks, (s) => ({ ok: true, data: s.trim() })]);
  base.regex = (re, msg) =>
    makeStringSchema([
      ...checks,
      (s, path) => (re.test(s) ? { ok: true, data: s } : { ok: false, issues: [{ path, message: msg || "Invalid format" }] }),
    ]);
  base.email = (msg) => base.regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, msg || "Invalid email");
  base.url = (msg) =>
    makeStringSchema([
      ...checks,
      (s, path) => {
        try {
          new URL(s);
          return { ok: true, data: s };
        } catch {
          return { ok: false, issues: [{ path, message: msg || "Invalid URL" }] };
        }
      },
    ]);
  return base;
}

function makeNumberSchema(checks = []) {
  const base = makeSchema((v, path) => {
    if (typeof v !== "number" || Number.isNaN(v)) {
      return { ok: false, issues: [{ path, message: "Expected number" }] };
    }
    for (const c of checks) {
      const out = c(v, path);
      if (!out.ok) return out;
    }
    return { ok: true, data: v };
  }, { type: "number", checks });

  base.min = (n, msg) =>
    makeNumberSchema([
      ...checks,
      (x, path) => (x >= n ? { ok: true, data: x } : { ok: false, issues: [{ path, message: msg || `Must be >= ${n}` }] }),
    ]);
  base.max = (n, msg) =>
    makeNumberSchema([
      ...checks,
      (x, path) => (x <= n ? { ok: true, data: x } : { ok: false, issues: [{ path, message: msg || `Must be <= ${n}` }] }),
    ]);
  base.int = (msg) =>
    makeNumberSchema([
      ...checks,
      (x, path) => (Number.isInteger(x) ? { ok: true, data: x } : { ok: false, issues: [{ path, message: msg || "Expected integer" }] }),
    ]);
  base.finite = (msg) =>
    makeNumberSchema([
      ...checks,
      (x, path) => (Number.isFinite(x) ? { ok: true, data: x } : { ok: false, issues: [{ path, message: msg || "Expected finite number" }] }),
    ]);
  base.nonnegative = () => base.min(0, "Must be >= 0");
  base.positive = () =>
    makeNumberSchema([
      ...checks,
      (x, path) => (x > 0 ? { ok: true, data: x } : { ok: false, issues: [{ path, message: "Must be > 0" }] }),
    ]);
  return base;
}

function makeArraySchema(itemSchema, checks = []) {
  const base = makeSchema((v, path) => {
    if (!Array.isArray(v)) return { ok: false, issues: [{ path, message: "Expected array" }] };
    for (const c of checks) {
      const out = c(v, path);
      if (!out.ok) return out;
    }
    const outArr = [];
    const issues = [];
    for (let i = 0; i < v.length; i++) {
      const res = itemSchema._parse(v[i], [...path, i]);
      if (res.ok) outArr.push(res.data);
      else issues.push(...res.issues);
    }
    return issues.length ? { ok: false, issues } : { ok: true, data: outArr };
  }, { type: "array", itemSchema, checks });

  base.min = (n, msg) =>
    makeArraySchema(itemSchema, [
      ...checks,
      (a, path) => (a.length >= n ? { ok: true, data: a } : { ok: false, issues: [{ path, message: msg || `Must have at least ${n} items` }] }),
    ]);
  base.max = (n, msg) =>
    makeArraySchema(itemSchema, [
      ...checks,
      (a, path) => (a.length <= n ? { ok: true, data: a } : { ok: false, issues: [{ path, message: msg || `Must have at most ${n} items` }] }),
    ]);
  return base;
}

function makeObjectSchema(shape, opts = { mode: "strip" }) {
  const base = makeSchema((v, path) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      return { ok: false, issues: [{ path, message: "Expected object" }] };
    }
    const out = {};
    const issues = [];
    for (const [k, fieldSchema] of Object.entries(shape)) {
      const res = fieldSchema._parse(v[k], [...path, k]);
      if (res.ok) {
        if (res.data !== undefined) out[k] = res.data;
      } else {
        issues.push(...res.issues);
      }
    }
    if (opts.mode === "passthrough") {
      for (const [k, val] of Object.entries(v)) {
        if (!Object.prototype.hasOwnProperty.call(shape, k)) out[k] = val;
      }
    } else if (opts.mode === "strict") {
      for (const k of Object.keys(v)) {
        if (!Object.prototype.hasOwnProperty.call(shape, k)) {
          issues.push({ path: [...path, k], message: `Unrecognized key: ${k}` });
        }
      }
    }
    return issues.length ? { ok: false, issues } : { ok: true, data: out };
  }, { type: "object", shape });

  base.shape = shape;
  base.extend = (extra) => makeObjectSchema({ ...shape, ...extra }, opts);
  base.partial = () => {
    const partialShape = {};
    for (const [k, fieldSchema] of Object.entries(shape)) {
      partialShape[k] = fieldSchema.optional();
    }
    return makeObjectSchema(partialShape, opts);
  };
  base.passthrough = () => makeObjectSchema(shape, { ...opts, mode: "passthrough" });
  base.strict = () => makeObjectSchema(shape, { ...opts, mode: "strict" });
  return base;
}

const fallbackZ = {
  string: () => makeStringSchema(),
  number: () => makeNumberSchema(),
  boolean: () =>
    makeSchema((v, path) =>
      typeof v === "boolean" ? { ok: true, data: v } : { ok: false, issues: [{ path, message: "Expected boolean" }] }
    ),
  any: () => makeSchema((v) => ({ ok: true, data: v })),
  unknown: () => makeSchema((v) => ({ ok: true, data: v })),
  literal: (expected) =>
    makeSchema((v, path) =>
      v === expected ? { ok: true, data: v } : { ok: false, issues: [{ path, message: `Expected literal ${JSON.stringify(expected)}` }] }
    ),
  enum: (values) =>
    makeSchema((v, path) =>
      values.includes(v) ? { ok: true, data: v } : { ok: false, issues: [{ path, message: `Expected one of: ${values.join(", ")}` }] }
    ),
  array: (itemSchema) => makeArraySchema(itemSchema),
  object: (shape) => makeObjectSchema(shape),
  union: (schemas) =>
    makeSchema((v, path) => {
      for (const s of schemas) {
        const res = s._parse(v, path);
        if (res.ok) return res;
      }
      return { ok: false, issues: [{ path, message: "Value did not match any union variant" }] };
    }),
  record: (keyOrValSchema, maybeValSchema) => {
    const valSchema = maybeValSchema || keyOrValSchema;
    return makeSchema((v, path) => {
      if (v === null || typeof v !== "object" || Array.isArray(v)) {
        return { ok: false, issues: [{ path, message: "Expected record object" }] };
      }
      const out = {};
      const issues = [];
      for (const [k, val] of Object.entries(v)) {
        const res = valSchema._parse(val, [...path, k]);
        if (res.ok) out[k] = res.data;
        else issues.push(...res.issues);
      }
      return issues.length ? { ok: false, issues } : { ok: true, data: out };
    });
  },
};

// ── Dynamic resolution with fallback status flags ───────────────────────────────────────────
let z;
let evaluateMath;
let tokenSetRatio;

export const depSources = {
  zod: "fallback",
  mathjs: "fallback",
  fuzzball: "fallback",
};

try {
  const zodMod = await import("zod");
  z = zodMod.z || zodMod.default?.z || zodMod.default;
  depSources.zod = "npm";
} catch (err) {
  if (!isModuleNotFound(err, "zod")) throw err;
  z = fallbackZ;
}

try {
  const mathMod = await import("mathjs");
  evaluateMath = mathMod.evaluate || mathMod.default?.evaluate;
  if (typeof evaluateMath !== "function") throw new Error("mathjs.evaluate unavailable");
  depSources.mathjs = "npm";
} catch (err) {
  if (!isModuleNotFound(err, "mathjs")) throw err;
  evaluateMath = fallbackEvaluateMath;
}

try {
  const fuzzMod = await import("fuzzball");
  tokenSetRatio = fuzzMod.token_set_ratio || fuzzMod.default?.token_set_ratio;
  if (typeof tokenSetRatio !== "function") throw new Error("fuzzball.token_set_ratio unavailable");
  depSources.fuzzball = "npm";
} catch (err) {
  if (!isModuleNotFound(err, "fuzzball")) throw err;
  tokenSetRatio = fallbackTokenSetRatio;
}

export { z, evaluateMath, tokenSetRatio };
