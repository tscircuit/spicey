import { describe, expect, test } from "bun:test"
import { parseNetlist, simulate } from "lib/index"
import { runNgspiceTransient } from "../fixtures/ngspice-transient"

describe("MOSFET and BJT transistor support (#1)", () => {
  test("NMOS inverter transient matches eecircuit-engine (ngspice)", async () => {
    const netlist = `
* NMOS common-source inverter
.model NMOD NMOS (VTO=1.5 KP=2e-3 LAMBDA=0.01)
Vdd vdd 0 DC 5
Vin gate 0 PULSE(0 5 1u 0.1u 0.1u 4u 10u)
Rd vdd drain 1k
M1 drain gate 0 0 NMOD W=100u L=100u
.tran 0.2u 10u
.end
`
    const { circuit, tran } = simulate(netlist)
    expect(circuit.M.length).toBe(1)
    expect(circuit.models.mosfet.has("nmod")).toBe(true)
    expect(tran).not.toBeNull()
    if (!tran) return

    const vDrain = tran.nodeVoltages.drain
    const vGate = tran.nodeVoltages.gate
    expect(vDrain).toBeDefined()
    expect(vGate).toBeDefined()
    if (!vDrain || !vGate) return

    const ng = await runNgspiceTransient(netlist)
    const ngTime = ng.time_s
    const ngDrain = ng.voltages.drain ?? ng.voltages.DRAIN
    expect(ngDrain).toBeDefined()
    if (!ngDrain) return

    // At t=0.5u (gate=0V, transistor OFF): drain pulled high to ~5V
    const idxLow = tran.times.findIndex((t) => t >= 0.5e-6)
    expect(vDrain[idxLow]!).toBeCloseTo(5.0, 1)

    // At t=3u (gate=5V, transistor ON): drain pulled low, matching ngspice
    const idxHigh = tran.times.findIndex((t) => t >= 3e-6)
    const ngIdxHigh = ngTime.findIndex((t) => t >= 3e-6)
    expect(vDrain[idxHigh]!).toBeLessThan(1.5)
    expect(Math.abs(vDrain[idxHigh]! - ngDrain[ngIdxHigh]!)).toBeLessThan(0.15)
  })

  test("CMOS inverter (NMOS + PMOS) transient matches eecircuit-engine (ngspice)", async () => {
    const netlist = `
* CMOS inverter
.model NMOD NMOS (VTO=1 KP=1e-3)
.model PMOD PMOS (VTO=-1 KP=1e-3)
Vdd vdd 0 DC 5
Vin in 0 PULSE(0 5 1u 0.1u 0.1u 4u 10u)
Mp out in vdd vdd PMOD W=100u L=100u
Mn out in 0 0 NMOD W=100u L=100u
Rload out 0 100k
.tran 0.2u 8u
.end
`
    const { circuit, tran } = simulate(netlist)
    expect(circuit.M.length).toBe(2)
    expect(tran).not.toBeNull()
    if (!tran) return

    const vOut = tran.nodeVoltages.out
    expect(vOut).toBeDefined()
    if (!vOut) return

    const ng = await runNgspiceTransient(netlist)
    const ngOut = ng.voltages.out ?? ng.voltages.OUT
    expect(ngOut).toBeDefined()
    if (!ngOut) return

    // Input LOW (t=0.4u) => PMOS ON, NMOS OFF => output ~5V
    const idxLow = tran.times.findIndex((t) => t >= 0.4e-6)
    const ngIdxLow = ng.time_s.findIndex((t) => t >= 0.4e-6)
    expect(vOut[idxLow]!).toBeGreaterThan(4.8)
    expect(Math.abs(vOut[idxLow]! - ngOut[ngIdxLow]!)).toBeLessThan(0.15)

    // Input HIGH (t=3u) => NMOS ON, PMOS OFF => output ~0V
    const idxHigh = tran.times.findIndex((t) => t >= 3e-6)
    const ngIdxHigh = ng.time_s.findIndex((t) => t >= 3e-6)
    expect(vOut[idxHigh]!).toBeLessThan(0.2)
    expect(Math.abs(vOut[idxHigh]! - ngOut[ngIdxHigh]!)).toBeLessThan(0.15)
  })

  test("NPN BJT common-emitter switch matches eecircuit-engine (ngspice)", async () => {
    const netlist = `
* NPN BJT common-emitter switch
.model Q2N NPN (IS=1e-14 BF=100)
Vcc vcc 0 DC 5
Vin in 0 PULSE(0 5 1u 0.1u 0.1u 4u 10u)
Rb in base 10k
Rc vcc col 1k
Q1 col base 0 Q2N
.tran 0.2u 8u
.end
`
    const { circuit, tran } = simulate(netlist)
    expect(circuit.Q.length).toBe(1)
    expect(circuit.models.bjt.has("q2n")).toBe(true)
    expect(tran).not.toBeNull()
    if (!tran) return

    const vCol = tran.nodeVoltages.col
    const vBase = tran.nodeVoltages.base
    expect(vCol).toBeDefined()
    expect(vBase).toBeDefined()
    if (!vCol || !vBase) return

    const ng = await runNgspiceTransient(netlist)
    const ngCol = ng.voltages.col ?? ng.voltages.COL
    expect(ngCol).toBeDefined()
    if (!ngCol) return

    // Input LOW (t=0.4u) => BJT cutoff => Vcol ~ 5V
    const idxOff = tran.times.findIndex((t) => t >= 0.4e-6)
    expect(vCol[idxOff]!).toBeCloseTo(5.0, 1)

    // Input HIGH (t=3u) => BJT saturated => Vbase ~ 0.65-0.8V, Vcol < 0.3V
    const idxOn = tran.times.findIndex((t) => t >= 3e-6)
    const ngIdxOn = ng.time_s.findIndex((t) => t >= 3e-6)
    expect(vBase[idxOn]!).toBeGreaterThan(0.55)
    expect(vBase[idxOn]!).toBeLessThan(0.9)
    expect(vCol[idxOn]!).toBeLessThan(0.3)
    expect(Math.abs(vCol[idxOn]! - ngCol[ngIdxOn]!)).toBeLessThan(0.2)
  })

  test("NMOS common-source small-signal AC gain matches analytical -gm*Rd", () => {
    // Vdd = 10V, Vgs = 3V, Vto = 1V => Vov = 2V
    // Kp = 1e-3, W/L = 1 => Id = 0.5 * 1e-3 * 4 = 2mA, Vd = 10 - 2mA * 2k = 6V (saturation: Vds=6 > Vov=2)
    // gm = Kp * (W/L) * Vov = 2mS => |Av| = gm * Rd = 2e-3 * 2000 = 4.0 (phase ~180 deg)
    const netlist = `
* NMOS common-source AC amplifier
.model NMOD NMOS (VTO=1 KP=1e-3 LAMBDA=0)
Vdd vdd 0 DC 10
Vin gate 0 DC 3 AC 1
Rd vdd drain 2k
M1 drain gate 0 0 NMOD W=100u L=100u
.ac lin 3 100 1000
.end
`
    const { ac } = simulate(netlist)
    expect(ac).not.toBeNull()
    if (!ac) return

    const vDrain = ac.nodeVoltages.drain
    expect(vDrain).toBeDefined()
    if (!vDrain) return

    for (const phasor of vDrain) {
      expect(phasor.abs()).toBeCloseTo(4.0, 1)
      expect(Math.abs(phasor.phaseDeg())).toBeCloseTo(180, 0)
    }
  })

  test("parseNetlist throws on unknown MOSFET or BJT model", () => {
    expect(() =>
      parseNetlist(`
M1 d g s s MISSING_NMOS
.end
`),
    ).toThrow(/Unknown \.model/)

    expect(() =>
      parseNetlist(`
Q1 c b e MISSING_NPN
.end
`),
    ).toThrow(/Unknown \.model/)
  })
})
