import {expect} from 'chai'

import {FEE_ORACLE_FIRST_VALID_ENV, FEE_ORACLE_SPIKE_CAP_ENV, feeOracleLiveCapProblems} from '../../src/utils/fee-oracle-live-policy.js'

const [BASE_CAP, BLOB_CAP] = FEE_ORACLE_SPIKE_CAP_ENV
const live = (caps: Record<string, unknown>) => ({DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE: 'live', [FEE_ORACLE_FIRST_VALID_ENV]: 'hold', ...caps})

describe('fee-oracle live-mode spike caps', () => {
  it('accepts a live oracle with both caps set to non-zero decimals', () => {
    expect(feeOracleLiveCapProblems(live({[BASE_CAP]: '100000000000000', [BLOB_CAP]: '6000000000000'}))).to.deep.equal([])
  })

  it('needs no caps in dry_run or when the mode is unset (Core default)', () => {
    expect(feeOracleLiveCapProblems({DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE: 'dry_run'})).to.deep.equal([])
    expect(feeOracleLiveCapProblems({})).to.deep.equal([])
    expect(feeOracleLiveCapProblems()).to.deep.equal([])
  })

  it('refuses a live oracle whose cap is missing, empty, zero or not a decimal integer', () => {
    const problems = feeOracleLiveCapProblems(live({[BLOB_CAP]: '6000000000000'}))
    expect(problems).to.have.length(1)
    expect(problems[0]).to.include(BASE_CAP).and.to.include('is not set').and.to.include('v0.3.0-beta.10')
    for (const [value, reason] of [['', 'is not set'], ['0', 'is 0'], ['000', 'is 0'], ['1e14', 'not an unsigned decimal integer'], ['-1', 'not an unsigned decimal integer'], ['0x10', 'not an unsigned decimal integer']]) {
      const [problem] = feeOracleLiveCapProblems(live({[BASE_CAP]: '1', [BLOB_CAP]: value}))
      expect(problem, value).to.include(BLOB_CAP).and.to.include(reason)
    }

    expect(feeOracleLiveCapProblems(live({}))).to.have.length(2)
  })

  it('refuses a live oracle whose first valid window policy is not hold', () => {
    const caps = {[BASE_CAP]: '1', [BLOB_CAP]: '1'}
    for (const value of [undefined, '', 'update']) {
      const problems = feeOracleLiveCapProblems(live({...caps, [FEE_ORACLE_FIRST_VALID_ENV]: value}))
      expect(problems, String(value)).to.have.length(1)
      expect(problems[0]).to.include(FEE_ORACLE_FIRST_VALID_ENV).and.to.include('hold')
    }
  })
})
