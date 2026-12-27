/**
 * Hardness — the closed-form robustness measure, ported to the browser.
 *
 * Port of butkeraites/hardness (MIT). The reference implementation is Python;
 * this is a reimplementation from its specification. The golden test against
 * that reference is not in this repository; what is here,
 * test/hardness-precision.test.mjs, covers numerical precision and input checks.
 *
 * The model: constraint j is  Σ_i a_ji·x_i − b_j ≤ 0, where every coefficient
 * a_ji is Uniform[aLo_ji, aHi_ji] and b_j is Uniform[bLo_j, bHi_j], all
 * independent. The signed violation Z_j is then a sum of independent, generally
 * non-identical uniforms plus a deterministic offset — a generalized
 * Irwin–Hall law whose CDF is an alternating inclusion–exclusion sum over the
 * 2^K subsets of its terms.
 *
 * Two scalars per constraint carry everything:
 *
 *   β_j = max(0, sup Z_j)                brittleness — the worst case
 *   I_j = ∫₀^{β_j} F_{Z_j}(t) dt         how much of the range is safe
 *   η_j = I_j / β_j  ∈ [0, 1]            hardness (:= 1 when β_j = 0)
 *
 * Two things a reimplementer gets wrong, both learned the hard way:
 *
 *   1. The lower integration limit term `[-τ_J]₊^{K+1}` is NOT optional. It is
 *      non-zero whenever τ_J < 0, which is common because L carries −bHi. Drop
 *      it and the probability mass on t < 0 — the *satisfied* region — leaks
 *      into the integral and inflates η.
 *   2. The alternating sum must NOT be evaluated in floating point. It divides
 *      by the product of the widths, so when widths differ by orders of
 *      magnitude every digit cancels. A solver returning 2e-17 where a weight
 *      should be 0 was enough to turn η = 0.75 into 0.00.
 *
 * So the sum is exact. A double is an integer multiple of 2^-1074, which makes
 * the sum exact integer arithmetic on BigInts, rounded once at the end. Cost is
 * Θ(2^K) per constraint and the integers grow with K and with the spread of the
 * widths: fine for the handful of terms the demos use (K ≤ 6), slow well before
 * MAX_K.
 */

const MAX_K = 20

const posPow = (u, k) => (u > 0n ? u ** k : 0n)
const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v)

const view = new DataView(new ArrayBuffer(8))

/** NaN and ±Infinity would otherwise come out looking like a valid η or
 *  probability, so they stop here. */
function assertFinite(...values) {
  if (!values.every(Number.isFinite)) {
    throw new RangeError(`Hardness needs finite numbers, got ${values.join(', ')}`)
  }
}

/** A finite double as an exact integer count of 2^-1074. */
function toFixed1074(x) {
  assertFinite(x)
  view.setFloat64(0, x)
  const bits = view.getBigUint64(0)
  const exponent = (bits >> 52n) & 0x7ffn
  let m = bits & 0xfffffffffffffn
  if (exponent > 0n) m = (m | (1n << 52n)) << (exponent - 1n)
  return bits >> 63n ? -m : m
}

const bitLength = n => (n === 0n ? 0 : n.toString(2).length)

/** n / d as a double, for BigInts with n ≥ 0 and d > 0. */
function quotient(n, d) {
  if (n === 0n) return 0
  const shift = bitLength(d) - bitLength(n) + 64
  const q = shift >= 0 ? (n << BigInt(shift)) / d : n / (d << BigInt(-shift))
  // Two steps: 2^-shift alone can underflow while the result does not.
  const half = Math.trunc(shift / 2)
  return Number(q) * 2 ** -half * 2 ** (half - shift)
}

/**
 * Turn one constraint's interval box and a fixed decision vector into the law
 * of its signed violation.
 *
 * Terms with zero width are deterministic and must be folded into a scalar
 * offset rather than modelled as degenerate uniforms — an earlier version of
 * the reference did the latter and produced η outside [0,1].
 */
export function buildDistribution({ aLo, aHi, bLo, bHi }, x) {
  const n = x.length
  const lTerms = []
  const rTerms = []
  let qSum = 0

  assertFinite(bLo, bHi)
  for (let i = 0; i < n; i++) {
    // Multiply by x_i FIRST, then order the endpoints: a negative x_i swaps them.
    const u = aLo[i] * x[i]
    const v = aHi[i] * x[i]
    // Checking the products covers the inputs and overflow alike.
    assertFinite(u, v)
    const p = Math.min(u, v)
    const q = Math.max(u, v)
    lTerms.push(p)
    rTerms.push(q - p)
    qSum += q
  }

  // The right-hand side enters as W ~ Uniform[−bHi, −bLo].
  lTerms.push(-bHi)
  const rb = bHi - bLo
  if (rb > 0) rTerms.push(rb)

  let offset = 0
  const l = []
  const r = []
  for (let i = 0; i < rTerms.length; i++) {
    if (rTerms[i] > 0) { l.push(lTerms[i]); r.push(rTerms[i]) }
    else offset += lTerms[i]
  }
  for (let i = rTerms.length; i < lTerms.length; i++) offset += lTerms[i]

  const betaSup = qSum - bLo
  const beta = Math.max(betaSup, 0)

  if (r.length === 0) return { degenerate: true, c: offset, K: 0, beta, betaSup }

  // The whole deterministic offset rides on the first random term.
  l[0] += offset
  return { degenerate: false, l, r, K: r.length, beta, betaSup }
}

/** The 2^K breakpoints of the piecewise polynomial, with inclusion–exclusion
 *  signs, as exact integers in a common unit of 2^(unit − 1074). Enumerated by
 *  bitmask so the subset sum is incremental. */
function knots(dist) {
  const { K } = dist
  let l = dist.l.map(toFixed1074)
  let r = dist.r.map(toFixed1074)

  // Dropping the trailing zero bits shared by every term keeps the integers small.
  const bits = [...l, ...r].reduce((a, v) => a | (v < 0n ? -v : v), 0n)
  const unit = BigInt(bitLength(bits & -bits) - 1)
  l = l.map(v => v >> unit)
  r = r.map(v => v >> unit)

  const taus = new Array(1 << K)
  const signs = new Array(1 << K)
  taus[0] = l.reduce((a, b) => a + b, 0n)
  signs[0] = 1n
  for (let mask = 1; mask < (1 << K); mask++) {
    const low = mask & -mask                 // lowest set bit
    const idx = 31 - Math.clz32(low)
    taus[mask] = taus[mask ^ low] + r[idx]
    signs[mask] = -signs[mask ^ low]
  }
  let denominator = r.reduce((a, b) => a * b, 1n)
  for (let i = 2; i <= K; i++) denominator *= BigInt(i)
  return { taus, signs, unit, denominator }
}

/** t in the units of `knots`, plus the extra bits needed if t is finer. */
function align(k, t) {
  const fixed = toFixed1074(t)
  const fine = fixed & ((1n << k.unit) - 1n)
  const extra = fine === 0n ? 0n : k.unit
  return { t: fixed >> (k.unit - extra), extra }
}

/** F_Z(t) — probability the violation is at most t. */
export function cdf(dist, t) {
  assertFinite(t)
  if (dist.degenerate) return t >= dist.c ? 1 : 0
  const k = dist._knots ?? (dist._knots = knots(dist))
  const K = BigInt(dist.K)
  const at = align(k, t)
  let sum = 0n
  for (let mask = 0; mask < k.taus.length; mask++) {
    sum += k.signs[mask] * posPow(at.t - (k.taus[mask] << at.extra), K)
  }
  return quotient(sum, k.denominator << (at.extra * K))
}

/** ∫₀^T F_Z(t) dt, exactly. */
export function integralF0T(dist, T) {
  assertFinite(T)
  if (dist.degenerate) return Math.max(0, T - Math.max(dist.c, 0))
  if (T <= 0) return 0
  const k = dist._knots ?? (dist._knots = knots(dist))
  const K = BigInt(dist.K)
  const at = align(k, T)
  let sum = 0n
  for (let mask = 0; mask < k.taus.length; mask++) {
    const tau = k.taus[mask] << at.extra
    sum += k.signs[mask] * (posPow(at.t - tau, K + 1n) - posPow(-tau, K + 1n))
  }
  // The widths in the denominator are in the coarser unit of `knots`; the shift
  // reconciles the two and returns the result to plain (not fixed-point) units.
  const shift = at.extra * (K + 1n) + 1074n
  return quotient(sum << k.unit, (k.denominator * (K + 1n)) << shift)
}

/** Per-constraint hardness, plus the pieces the demo displays. */
export function constraintHardness(constraint, x) {
  const dist = buildDistribution(constraint, x)
  const { beta } = dist
  if (beta <= 0) {
    return { eta: 1, beta: 0, integral: 0, expectedViolation: 0, pFeasible: 1, K: dist.K }
  }
  const integral = integralF0T(dist, beta)
  const eta = integral / beta
  return {
    eta,
    beta,
    integral,
    // E[Z⁺] — the expected amount by which this constraint is violated.
    expectedViolation: Math.max(beta - integral, 0),
    pFeasible: cdf(dist, 0),
    K: dist.K,
  }
}

/**
 * Hardness of a decision vector against the whole constraint set.
 *
 * The two modes share every per-constraint computation and differ only in how
 * they average — but that difference is enough to invert the ranking of
 * candidate solutions outright, which is the whole reason the demo shows both.
 *
 *   weighted    η = Σ_j w_j η_j                 (default w_j = 1/m)
 *   aggregated  η = 1 − Σ_j E[Z_j⁺] / Σ_j β_j   (a β-weighted mean of the η_j)
 */
export function hardness(constraints, x, { mode = 'weighted', weights = null, integer = false } = {}) {
  // Integrality needs no special mathematics — the randomness lives in the
  // coefficients, so an integer x is simply a fixed x. What the reference does
  // do is SNAP components already within 1e-9 of an integer, and score the
  // snapped vector.
  if (integer) x = x.map(v => (Math.abs(v - Math.round(v)) <= 1e-9 ? Math.round(v) : v))
  const per = constraints.map(c => constraintHardness(c, x))

  if (mode === 'aggregated') {
    const betaSum = per.reduce((a, p) => a + p.beta, 0)
    if (betaSum <= 0) return { eta: 1, per, betaSum: 0 }
    const violSum = per.reduce((a, p) => a + p.expectedViolation, 0)
    return { eta: clamp01(1 - violSum / betaSum), per, betaSum }
  }

  // The reference treats a weight vector that does not already sum to 1 as
  // relative and renormalizes it (numpy.isclose tolerance: |sum − 1| > 1.001e-5).
  let w = weights ?? per.map(() => 1 / per.length)
  const wSum = w.reduce((a, b) => a + b, 0)
  if (Math.abs(wSum - 1) > 1.001e-5 && wSum !== 0) w = w.map(v => v / wSum)
  const eta = per.reduce((a, p, j) => a + w[j] * p.eta, 0)
  // The reference's weighted path has no clamp and can return a value a few
  // ULPs above 1. Clamping here is a deliberate divergence, and the fixture
  // test accounts for it.
  return { eta: clamp01(eta), per, betaSum: per.reduce((a, p) => a + p.beta, 0) }
}

/* ------------------------------------------------------ competing measures */

/** Worst-case total violation. Ignores everything about the distribution
 *  between nominal and worst case, which is exactly its problem. */
export function brittleness(constraints, x) {
  return constraints.reduce((a, c) => a + buildDistribution(c, x).beta, 0)
}

/**
 * NVDIC (Cheng, Liu, Tang & Tan 2017) — normalized violation degree of the
 * interval constraint. Lower is more robust, so it is the mirror image of η.
 *
 * It compares the CENTRE of the interval-valued left-hand side against the
 * centre of the right-hand side, normalized by their magnitudes. Everything it
 * knows about a plan comes from those centres — which is precisely why it goes
 * to exactly zero the moment the nominal problem is feasible, and stays there.
 * On the microgrid case that is four of seven plans: it cannot rank them at all.
 */
export function nvdic(constraints, x) {
  const safeDiv = (num, den) => (den === 0 ? 0 : num / den)
  let total = 0
  for (const c of constraints) {
    let lo = 0
    let up = 0
    for (let i = 0; i < x.length; i++) {
      const u = c.aLo[i] * x[i]
      const v = c.aHi[i] * x[i]
      lo += Math.min(u, v)
      up += Math.max(u, v)
    }
    const gc = 0.5 * (lo + up)
    const bc = 0.5 * (c.bLo + c.bHi)
    total += Math.max(safeDiv(gc - bc, Math.abs(gc) + Math.abs(bc)), 0)
  }
  return total
}

/* --------------------------------------------------------------- sampling */

/** Deterministic PRNG so a visitor's "roll scenarios" is reproducible within a
 *  session and identical across reloads. mulberry32 — small, fast, adequate. */
export function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Draw scenarios and measure what actually happens: how often the plan fails,
 * and by how much on average. This is the empirical counterpart the closed form
 * is supposed to predict — showing them converge is the demo's proof.
 */
export function simulate(constraints, x, { scenarios = 20000, seed = 99991 } = {}) {
  const rand = rng(seed)
  const shortfalls = new Float64Array(scenarios)
  let violated = 0
  let total = 0

  for (let s = 0; s < scenarios; s++) {
    // Shortfall is the SUM of positive violations across constraints, not the
    // largest one: two periods each short by 1 MW is a 2 MW problem, and
    // taking the max would report it as 1. Verified against the reference —
    // the max reading is 18% low on the all-solar plan.
    let shortfall = 0
    for (const c of constraints) {
      let z = -(c.bLo + rand() * (c.bHi - c.bLo))
      for (let i = 0; i < x.length; i++) {
        z += (c.aLo[i] + rand() * (c.aHi[i] - c.aLo[i])) * x[i]
      }
      if (z > 0) shortfall += z
    }
    shortfalls[s] = shortfall
    if (shortfall > 0) violated++
    total += shortfall
  }

  return {
    shortfalls,
    expectedShortfall: total / scenarios,
    violationRate: violated / scenarios,
    scenarios,
  }
}

/** Bin a sample for display. */
export function histogram(values, bins = 36) {
  let lo = Infinity
  let hi = -Infinity
  for (const v of values) { if (v < lo) lo = v; if (v > hi) hi = v }
  if (!(hi > lo)) return { bins: [], lo, hi, width: 0 }
  const width = (hi - lo) / bins
  const counts = new Array(bins).fill(0)
  for (const v of values) {
    const k = Math.min(bins - 1, Math.floor((v - lo) / width))
    counts[k]++
  }
  return {
    bins: counts.map((n, i) => [lo + (i + 0.5) * width, n / values.length / width]),
    lo, hi, width,
  }
}
