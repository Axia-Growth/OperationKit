// obj 902541 (CodeQL js/unvalidated-dynamic-method-call): the DCR callback picks the
// grant store by the URL's :connectorId. Only the map's own keys may resolve.
import { describe, it, expect } from 'vitest'
import { grantStoreFor } from './user-dcr.js'
import { DCR_GRANT_STORES } from '../connectors/dcr-grant-stores.js'
import { CONNECTOR_ID as NOTION_ID, storeOAuthGrant as storeNotionGrant } from '../connectors/defs/notion.js'
import { CONNECTOR_ID as LINEAR_ID, storeOAuthGrant as storeLinearGrant } from '../connectors/defs/linear.js'

describe('grantStoreFor', () => {
  it('returns the wired store for every registered dcr_mcp connector', () => {
    expect(grantStoreFor(NOTION_ID)).toBe(storeNotionGrant)
    expect(grantStoreFor(LINEAR_ID)).toBe(storeLinearGrant)
    for (const id of Object.keys(DCR_GRANT_STORES)) expect(grantStoreFor(id)).toBe(DCR_GRANT_STORES[id])
  })

  it('never resolves an inherited or unknown name to a callable', () => {
    for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__', 'not-a-connector', '']) {
      expect(grantStoreFor(id)).toBeUndefined()
    }
  })
})
