# spicey

Run [SPICE](https://en.wikipedia.org/wiki/SPICE) simulations in native JavaScript/TypeScript. An alternative to [ngspice](https://ngspice.sourceforge.io/).

[![npm version](https://img.shields.io/npm/v/spicey.svg)](https://www.npmjs.com/package/spicey)

## Install

```bash
bun add spicey
# or
npm install spicey
```

## Usage

### AC analysis

```ts
import { simulate, formatAcResult } from "spicey"

const netlist = `
Demo of a simple AC circuit

v1 1 0 dc 0 ac 1
r1 1 2 30
c1 2 0 100u
.ac dec 100 1 100

.end
`

const result = simulate(netlist)
console.log(formatAcResult(result.ac))
```

### Transient analysis with MOSFETs & BJTs

```ts
import { simulate, formatTranResult, spiceyTranToVGraphs } from "spicey"

const netlist = `
* NMOS common-source inverter
.model NMOD NMOS (VTO=1.5 KP=2e-3 LAMBDA=0.01)
Vdd vdd 0 DC 5
Vin gate 0 PULSE(0 5 1u 0.1u 0.1u 4u 10u)
Rd vdd drain 1k
M1 drain gate 0 0 NMOD W=100u L=100u
.print tran v(gate) v(drain)
.tran 0.2u 10u
.end
`

const { circuit, tran } = simulate(netlist)
console.log(formatTranResult(tran))

// Convert transient waveforms into Circuit JSON voltage graphs for circuit-to-svg
const graphs = spiceyTranToVGraphs(tran, circuit, "nmos_inverter")
```

## Supported SPICE elements & directives

- **Passives:** Resistors (`R`), Capacitors (`C`), Inductors (`L`)
- **Sources:** Independent Voltage Sources (`V`) with `DC`, `AC`, `PULSE(...)`, `PWL(...)`
- **Semiconductors & switches:**
  - Diodes (`D` + `.model <name> D (IS=... N=...)`)
  - Voltage-controlled switches (`S` + `.model <name> SW/VSWITCH (RON=... ROFF=... VON=... VOFF=... VT=... VH=...)`)
  - Level-1 MOSFETs (`M<name> <d> <g> <s> [<b>] <model> [W=...] [L=...]` + `.model <name> NMOS/PMOS (VTO=... KP=... LAMBDA=...)`)
  - Ebers-Moll BJTs (`Q<name> <c> <b> <e> <model>` + `.model <name> NPN/PNP (IS=... BF=... BR=... NF=... NR=...)`)
- **Analyses & probes:** `.ac dec|lin <N> <f1> <f2>`, `.tran <dt> <tstop>`, `.print tran v(<node>)`

## Directory structure

```
lib/
  analysis/            # High-level simulation entry points (simulate, simulateAC, simulateTRAN)
  constants/           # Shared numeric and physical constants
  formatting/          # Table and Circuit JSON voltage-graph formatters
  math/                # Complex arithmetic and dense real/complex linear solvers
  parsing/             # SPICE netlist parser and circuit data structures
  stamping/            # Modified nodal analysis (MNA) stamping helpers and transistor models
  utils/               # Generic helpers (e.g., logarithmic sweeps)
```
