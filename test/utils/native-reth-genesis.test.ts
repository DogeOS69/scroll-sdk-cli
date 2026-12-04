import {expect} from 'chai'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {validateGenesisForkSchedule, validateGenesisForkScheduleFile} from '../../src/utils/genesis-predeploys.js'
import {inspectGenesisForkSchedule} from '../../src/utils/native-reth-genesis.js'

const FRESH = {chainId: 1, euclidV2Time: 0, feynmanTime: 0, galileoTime: 0, galileoV2Time: 0, tsukiTime: 0, tsukiV2Time: 0}
const without = (forks: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(forks).filter(([name]) => name !== key))

describe('L2 genesis hardfork schedule', () => {
  it('accepts a fresh schedule with every fork through TsukiV2 at 0', () => {
    expect(inspectGenesisForkSchedule(FRESH)).to.deep.equal({errors: [], warnings: []})
    expect(inspectGenesisForkSchedule({...FRESH, tsukiV2Time: '0x0'})).to.deep.equal({errors: [], warnings: []})
  })

  it('requires tsukiV2Time', () => {
    const result = inspectGenesisForkSchedule(without(FRESH, 'tsukiV2Time'))
    expect(result.errors).to.have.length(1)
    expect(result.errors[0]).to.include('tsukiV2Time is missing')
    // A running chain must schedule TsukiV2 in the future, never retroactively at 0.
    expect(result.errors[0]).to.include('future activation timestamp').and.to.include('never 0')
    const noTsuki = inspectGenesisForkSchedule(without(without(FRESH, 'tsukiV2Time'), 'tsukiTime'))
    expect(noTsuki.errors[0]).to.include('add tsukiTime and tsukiV2Time')
  })

  it('warns, but does not refuse, a scheduled TsukiV2 activation', () => {
    const result = inspectGenesisForkSchedule({...FRESH, tsukiV2Time: 1_790_031_000})
    expect(result.errors).to.deep.equal([])
    expect(result.warnings).to.have.length(1)
    expect(result.warnings[0]).to.include('tsukiV2Time is 1790031000, not 0')
  })

  it('refuses the retired tsukiFeeParamsTime and unknown fork spellings, as Core does', () => {
    expect(inspectGenesisForkSchedule({...FRESH, tsukiFeeParamsTime: 0}).errors).to.deep.equal([
      'L2 genesis config.tsukiFeeParamsTime is retired (TsukiV2 replaced it); remove it and set config.tsukiV2Time',
    ])
    expect(inspectGenesisForkSchedule({...FRESH, tsukiV3Time: 0}).errors[0]).to.include('config.tsukiV3Time names a DogeOS hardfork')
    // Deprecated GalileoV2 aliases stay accepted.
    expect(inspectGenesisForkSchedule({...without(FRESH, 'galileoV2Time'), galdogeosTime: 0}).errors).to.deep.equal([])
  })

  it('refuses a fork without its predecessor, out of order, or set twice', () => {
    expect(inspectGenesisForkSchedule(without(FRESH, 'tsukiTime')).errors).to.deep.equal(['L2 genesis config sets tsukiV2Time without tsukiTime'])
    expect(inspectGenesisForkSchedule({...FRESH, tsukiTime: 10, tsukiV2Time: 5}).errors).to.deep.equal(['L2 genesis config.tsukiV2Time (5) is earlier than tsukiTime (10)'])
    expect(inspectGenesisForkSchedule({...without(FRESH, 'galileoV2Time'), galdogeos: 0, galileoV2Time: 1}).errors[0]).to.include('galileoV2Time twice')
    expect(inspectGenesisForkSchedule({...FRESH, tsukiV2Time: -1}).errors[0]).to.include('non-negative integer')
    expect(inspectGenesisForkSchedule().errors).to.deep.equal(['L2 genesis has no config object'])
  })
})

describe('generated genesis hardfork schedule gate', () => {
  it('refuses an rc.11-style schedule without tsukiV2Time and names the contracts release to use', () => {
    expect(() => validateGenesisForkSchedule(without(FRESH, 'tsukiV2Time'), 'values/genesis.yaml'))
      .to.throw('values/genesis.yaml has an unsupported hardfork schedule').and.to.match(/rc\.12/)
    expect(validateGenesisForkSchedule(FRESH, 'values/genesis.yaml')).to.deep.equal([])
    expect(validateGenesisForkSchedule({...FRESH, tsukiV2Time: 1_800_000_000}, 'values/genesis.yaml')).to.have.length(1)
  })

  it('reads the schedule from genesis.yaml scrollConfig in string or object form', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genesis-forks-'))
    try {
      const file = path.join(dir, 'genesis.yaml')
      fs.writeFileSync(file, yaml.dump({scrollConfig: JSON.stringify({alloc: {}, config: FRESH})}))
      expect(validateGenesisForkScheduleFile(file)).to.deep.equal([])
      fs.writeFileSync(file, yaml.dump({scrollConfig: {alloc: {}, config: without(FRESH, 'tsukiV2Time')}}))
      expect(() => validateGenesisForkScheduleFile(file)).to.throw('Generated genesis has an unsupported hardfork schedule')
      fs.writeFileSync(file, 'scrollConfig: "{not json"')
      expect(() => validateGenesisForkScheduleFile(file)).to.throw('valid genesis config')
    } finally {
      fs.rmSync(dir, {force: true, recursive: true})
    }
  })
})

