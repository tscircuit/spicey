import { EPS } from "../constants/EPS"

/**
 * LU factorization of the real system matrix with the same partial pivoting
 * and elimination order as {@link solveReal}. The right-hand side is not part
 * of the factorization, so the same factor can be reused for every step whose
 * system matrix is unchanged (e.g. every transient step of a linear R/C/L/V
 * circuit). Only non-zero multipliers and upper-triangular entries are stored,
 * so solving with a reused factor costs O(nnz) instead of O(n^2).
 */
type RealFactorization = {
  n: number
  /** Row k is swapped with row `swaps[k]` during elimination step k. */
  swaps: number[]
  /** For step k, flat `[rowIndex, multiplier, ...]` pairs with `|f| >= EPS`. */
  eliminations: number[][]
  /** Diagonal of the upper triangular factor. */
  pivots: number[]
  /** For row i, flat `[column, value, ...]` pairs with `value !== 0` and `column > i`. */
  upperRows: number[][]
}

function factorReal(A: number[][]): RealFactorization {
  const n = A.length
  const upper: number[][] = new Array(n)
  for (let i = 0; i < n; i++) {
    const row = A[i]
    if (!row) throw new Error("Matrix dimensions mismatch")
    upper[i] = row.slice()
  }
  const swaps: number[] = new Array(n)
  const eliminations: number[][] = new Array(n)

  for (let k = 0; k < n; k++) {
    let imax = k
    const pivotRow = upper[k]
    if (!pivotRow) throw new Error("Matrix row missing")
    let vmax = Math.abs(pivotRow[k] ?? 0)
    for (let i = k + 1; i < n; i++) {
      const row = upper[i]
      if (!row) throw new Error("Matrix row missing")
      const v = Math.abs(row[k] ?? 0)
      if (v > vmax) {
        vmax = v
        imax = i
      }
    }
    if (vmax < EPS) throw new Error("Singular matrix (real)")

    if (imax !== k) {
      const tmp = upper[k]
      upper[k] = upper[imax]!
      upper[imax] = tmp!
    }
    swaps[k] = imax

    const pivotRowUpdated = upper[k]
    if (!pivotRowUpdated) throw new Error("Pivot row missing")
    const pivot = pivotRowUpdated[k]
    if (pivot == null) throw new Error("Zero pivot encountered")

    const multipliers: number[] = []
    for (let i = k + 1; i < n; i++) {
      const row = upper[i]
      if (!row) throw new Error("Matrix row missing")
      const entry = row[k]
      if (entry == null) continue
      const f = entry / pivot
      if (Math.abs(f) < EPS) continue
      multipliers.push(i, f)
      for (let j = k + 1; j < n; j++) {
        const target = row[j]
        const source = pivotRowUpdated[j]
        if (target == null || source == null) continue
        row[j] = target - f * source
      }
    }
    eliminations[k] = multipliers
  }

  const pivots: number[] = new Array(n)
  const upperRows: number[][] = new Array(n)
  for (let i = 0; i < n; i++) {
    const row = upper[i]!
    pivots[i] = row[i]!
    const entries: number[] = []
    for (let j = i + 1; j < n; j++) {
      const value = row[j]
      if (value == null || value === 0) continue
      entries.push(j, value)
    }
    upperRows[i] = entries
  }

  return { n, swaps, eliminations, pivots, upperRows }
}

/**
 * Solve a system using a factorization from {@link factorReal}. Performs the
 * same floating point operations in the same order as {@link solveReal}, so
 * the solution is bit-identical to solving the matrix from scratch.
 *
 * When the original matrix is supplied, non-finite solutions fall back to
 * {@link solveReal} so that multiplying skipped zero coefficients by a
 * non-finite value behaves exactly like the dense solver.
 */
function solveFactoredReal(
  factor: RealFactorization,
  b: number[],
  originalMatrix?: number[][],
): number[] {
  const { n, swaps, eliminations, pivots, upperRows } = factor
  if (b.length !== n) throw new Error("Matrix dimensions mismatch")
  const y = new Array(n)
  for (let i = 0; i < n; i++) {
    const bi = b[i]
    if (bi == null) throw new Error("Matrix dimensions mismatch")
    y[i] = bi
  }

  for (let k = 0; k < n; k++) {
    const imax = swaps[k]!
    if (imax !== k) {
      const tmp = y[k]
      y[k] = y[imax]
      y[imax] = tmp
    }
    const yk = y[k]!
    const multipliers = eliminations[k]!
    for (let m = 0; m < multipliers.length; m += 2) {
      const i = multipliers[m]!
      const f = multipliers[m + 1]!
      y[i] = y[i]! - f * yk
    }
  }

  const x = new Array(n).fill(0)
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i]!
    const entries = upperRows[i]!
    for (let m = 0; m < entries.length; m += 2) {
      const coeff = entries[m + 1]!
      const sol = x[entries[m]!]
      if (sol == null) continue
      s -= coeff * sol
    }
    const pivot = pivots[i]
    if (pivot == null) throw new Error("Zero pivot on back-substitution")
    x[i] = s / pivot
  }

  if (originalMatrix) {
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(x[i]!)) {
        return solveReal(
          originalMatrix.map((row) => row.slice()),
          b,
        )
      }
    }
  }
  return x
}

function solveReal(A: number[][], b: number[]) {
  const n = A.length
  for (let i = 0; i < n; i++) {
    const row = A[i]
    const bi = b[i]
    if (!row || bi == null) throw new Error("Matrix dimensions mismatch")
    const copy = row.slice()
    copy.push(bi)
    A[i] = copy
  }

  for (let k = 0; k < n; k++) {
    let imax = k
    const pivotRow = A[k]
    if (!pivotRow) throw new Error("Matrix row missing")
    let vmax = Math.abs(pivotRow[k] ?? 0)
    for (let i = k + 1; i < n; i++) {
      const row = A[i]
      if (!row) throw new Error("Matrix row missing")
      const v = Math.abs(row[k] ?? 0)
      if (v > vmax) {
        vmax = v
        imax = i
      }
    }
    if (vmax < EPS) throw new Error("Singular matrix (real)")

    if (imax !== k) {
      const tmp = A[k]
      A[k] = A[imax]!
      A[imax] = tmp!
    }

    const pivotRowUpdated = A[k]
    if (!pivotRowUpdated) throw new Error("Pivot row missing")
    const pivot = pivotRowUpdated[k]
    if (pivot == null) throw new Error("Zero pivot encountered")
    for (let i = k + 1; i < n; i++) {
      const row = A[i]
      if (!row) throw new Error("Matrix row missing")
      const entry = row[k]
      if (entry == null) continue
      const f = entry / pivot
      if (Math.abs(f) < EPS) continue
      for (let j = k; j <= n; j++) {
        const target = row[j]
        const source = pivotRowUpdated[j]
        if (target == null || source == null) continue
        row[j] = target - f * source
      }
    }
  }

  const x = new Array(n).fill(0)
  for (let i = n - 1; i >= 0; i--) {
    const row = A[i]
    if (!row) throw new Error("Matrix row missing")
    let s = row[n]
    if (s == null) throw new Error("Augmented column missing")
    for (let j = i + 1; j < n; j++) {
      const coeff = row[j]
      const sol = x[j]
      if (coeff == null || sol == null) continue
      s -= coeff * sol
    }
    const pivot = row[i]
    if (pivot == null) throw new Error("Zero pivot on back-substitution")
    x[i] = s / pivot
  }
  return x
}

export { solveReal, factorReal, solveFactoredReal }
export type { RealFactorization }
