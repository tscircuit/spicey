import type { CircuitNodeIndex } from "../parsing/parseNetlist"

function stampTransconductanceReal(
  A: number[][],
  nidx: CircuitNodeIndex,
  nOutPlus: number,
  nOutMinus: number,
  nCtrlPlus: number,
  nCtrlMinus: number,
  gm: number,
) {
  const iOutP = nidx.matrixIndexOfNode(nOutPlus)
  const iOutM = nidx.matrixIndexOfNode(nOutMinus)
  const iCtrlP = nidx.matrixIndexOfNode(nCtrlPlus)
  const iCtrlM = nidx.matrixIndexOfNode(nCtrlMinus)

  if (iOutP >= 0) {
    const row = A[iOutP]
    if (!row) throw new Error("Matrix row missing while stamping")
    if (iCtrlP >= 0) row[iCtrlP] = (row[iCtrlP] ?? 0) + gm
    if (iCtrlM >= 0) row[iCtrlM] = (row[iCtrlM] ?? 0) - gm
  }
  if (iOutM >= 0) {
    const row = A[iOutM]
    if (!row) throw new Error("Matrix row missing while stamping")
    if (iCtrlP >= 0) row[iCtrlP] = (row[iCtrlP] ?? 0) - gm
    if (iCtrlM >= 0) row[iCtrlM] = (row[iCtrlM] ?? 0) + gm
  }
}

export { stampTransconductanceReal }
