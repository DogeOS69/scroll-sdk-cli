import {expect} from 'chai'

import {s3ArchivePublicBaseUrlFindings} from '../../src/utils/s3-archive.js'

const findings = (publicBaseUrl: string, bucket = 'dogeos-da', region = 'us-west-2') =>
  s3ArchivePublicBaseUrlFindings({bucket, keyPrefix: 'mainnet/blobs', publicBaseUrl, region})

describe('s3ArchivePublicBaseUrlFindings host forms', () => {
  it('accepts the direct S3 forms that name the archive bucket and region', () => {
    for (const [url, bucket, region] of [
      ['https://dogeos-da.s3.dualstack.us-west-2.amazonaws.com', 'dogeos-da', 'us-west-2'],
      ['https://s3.dualstack.us-west-2.amazonaws.com/dogeos-da', 'dogeos-da', 'us-west-2'],
      ['https://da.example.org.s3.us-west-2.amazonaws.com', 'da.example.org', 'us-west-2'],
      ['https://s3.us-west-2.amazonaws.com/da.example.org', 'da.example.org', 'us-west-2'],
      ['https://dogeos-da.s3.cn-north-1.amazonaws.com.cn', 'dogeos-da', 'cn-north-1'],
      ['https://s3.amazonaws.com/dogeos-da', 'dogeos-da', 'us-east-1'],
      ['https://legacy-da.s3.amazonaws.com', 'Legacy-DA', 'us-east-1'],
    ] as const) {
      expect(findings(url, bucket, region), url).to.deep.equal({errors: [], warnings: []})
    }
  })

  it('treats S3 website and access point hosts as custom hosts', () => {
    for (const url of [
      'http://dogeos-da.s3-website-us-west-2.amazonaws.com',
      'https://da-123456789012.s3-accesspoint.us-west-2.amazonaws.com',
    ]) {
      expect(findings(url), url).to.deep.equal({errors: [], warnings: []})
    }

    const doubled = findings('http://dogeos-da.s3-website-us-west-2.amazonaws.com/mainnet/blobs')
    expect(doubled.errors).to.deep.equal([])
    expect(doubled.warnings).to.have.length(1)
  })

  it('refuses a dotted bucket or China region that differs from the archive config', () => {
    expect(findings('https://other.example.org.s3.us-west-2.amazonaws.com', 'da.example.org').errors[0]).to.include('names S3 bucket other.example.org')
    expect(findings('https://dogeos-da.s3.cn-northwest-1.amazonaws.com.cn', 'dogeos-da', 'cn-north-1').errors[0]).to.include('names S3 region cn-northwest-1')
  })
})
