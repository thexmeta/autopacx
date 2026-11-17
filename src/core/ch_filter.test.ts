import { describe, it } from 'vitest'
import { matchesGlobPattern } from '@core/glob-pattern'

describe('dbg', () => {
  it('dbg', () => {
    const n = 'clickhouse-common-static-dbg_26.10.5.57_amd64.deb'
    const p = '*common-static_*deb'
    console.log('single pattern:', matchesGlobPattern(n, p))
    console.log('full pattern:', matchesGlobPattern(n, '*common-static_*deb, *server*deb,'))
  })
})
