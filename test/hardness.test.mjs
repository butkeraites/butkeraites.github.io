/**
 * Precision of the closed form when interval widths differ by orders of
 * magnitude. Expected values do not come from the code under test: they are
 * analytic (symmetry, continuity) or were computed with rational arithmetic and
 * confirmed by Monte Carlo.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { constraintHardness, hardness } from '../src/demos/lib/hardness.mjs'

const near = (got, want, tol, label = '') =>
  assert.ok(Math.abs(got - want) <= tol, `${label} got ${got}, expected ${want} ± ${tol}`)

/** One constraint  Σ U[0, width_i] ≤ b, at x = 1. */
const box = (widths, b) =>
  [{ aLo: widths.map(() => 0), aHi: widths, bLo: b, bHi: b }, widths.map(() => 1)]

test('one wide term and eleven narrow ones', () => {
  const [c, x] = box([1, ...Array(11).fill(0.01)], 0.555)
  const h = constraintHardness(c, x)
  near(h.eta, 0.7746921922, 1e-9, 'eta')
  near(h.pFeasible, 0.5, 1e-12, 'pFeasible (b is the centre of symmetry)')
})

// What the SIROM solver actually returns: a residue where a weight should be 0.
const ASSETS = (target, iv) =>
  ({ aLo: iv.map(a => -a[1]), aHi: iv.map(a => -a[0]), bLo: -target, bHi: -target })
const IV = [[0.096, 0.224], [0.081, 0.249], [0.059, 0.131], [0.034, 0.066], [0.017, 0.153], [0.022, 0.038]]

test('a solver residue of 1e-17 changes nothing', () => {
  const c = ASSETS(0.105, IV)
  const clean = hardness([c], [0, 0.25, 0.35, 0.4, 0, 0]).eta
  const dusty = hardness([c], [0, 0.25, 0.35, 0.4, 0, 1.9164886070741634e-17]).eta
  near(clean, 0.7507131705, 1e-9, 'clean')
  near(dusty, clean, 1e-12, 'dusty')
})

test('two residues at once stay exact', () => {
  const c = ASSETS(0.105, IV)
  const x = [0.3, 0.3, 0.35, 0, 0, 0]
  near(hardness([c], [0.3, 0.3, 0.35, 1e-16, 3e-17, 0]).eta, hardness([c], x).eta, 1e-12)
})
