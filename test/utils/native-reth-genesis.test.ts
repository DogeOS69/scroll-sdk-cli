import {expect} from 'chai'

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
