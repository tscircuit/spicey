import { expect, test } from "bun:test"
import { factorReal, solveFactoredReal, solveReal } from "lib/math/solveReal"

function createRandom(seed: number) {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
}

test("factored real solve matches dense solve bit-for-bit", () => {
  const random = createRandom(42)
  for (let n = 1; n <= 12; n++) {
    for (let trial = 0; trial < 20; trial++) {
      const A = Array.from({ length: n }, () =>
        Array.from({ length: n }, () =>
          random() < 0.5 ? 0 : (random() - 0.5) * 10,
        ),
      )
      // Keep the matrix non-singular by strengthening the diagonal.
      for (let i = 0; i < n; i++) A[i]![i] = (A[i]![i] ?? 0) + 5
      const b = Array.from({ length: n }, () => (random() - 0.5) * 100)

      const dense = solveReal(
        A.map((row) => row.slice()),
        b.slice(),
      )
      const factor = factorReal(A)
      const factored = solveFactoredReal(factor, b.slice(), A)

      expect(factored).toEqual(dense)
      for (let i = 0; i < n; i++) {
        expect(Object.is(factored[i], dense[i])).toBe(true)
      }
    }
  }
})
