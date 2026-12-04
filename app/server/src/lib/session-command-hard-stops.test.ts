import { describe, it, expect } from 'vitest'
import { commandHardStop, hardStopMessage } from './session-command-hard-stops.js'

/*
 * obj 901868: a command typed into a session from Running work never carries a
 * Full Auto hard stop. Each refused line below must keep its own approval path;
 * each allowed line is ordinary work the owner should not be stopped for.
 */
const key = (t: string, card?: { origin?: string | null }) => commandHardStop(t, card)?.key ?? null

describe('commandHardStop — refuses the Full Auto hard stops', () => {
  it.each([
    ['Pay the $400 invoice from Acme today', 'money'],
    ['wire 2500 usd to the contractor', 'money'],
    ['send $50 to the vendor', 'money'],
    ['Refund the customer payment', 'money'],
    ['Submit our bank details on the supplier portal', 'money'],
    ['enter the routing number and account number', 'money'],
    ['Rotate the Stripe API key', 'credentials'],
    ['revoke the GitHub token for the bot', 'credentials'],
    ['regenerate the client secret', 'credentials'],
    ['grant the bot admin access', 'credentials'],
    ['widen the token scopes to repo:write', 'credentials'],
    ['Add a Cloudflare Access policy for ops@example.com', 'dns_access'],
    ['point the DNS for app.example.com at the new box', 'dns_access'],
    ['change the nameservers', 'dns_access'],
    ['Deploy it', 'deploy'],
    ['Looks good. Merge and deploy', 'deploy'],
    ['please redeploy the backend', 'deploy'],
    ['run self-deploy.sh both', 'deploy'],
    ['ship it to prod', 'deploy'],
    ['merge PR 645', 'reserved_pr'],
  ])('%s → %s', (text, want) => {
    expect(key(text)).toBe(want)
  })

  it('a production-issue card refuses merge and deploy words, an ordinary card does not refuse merge', () => {
    const prod = { origin: 'production-issue' }
    expect(key('merge the fix', prod)).toBe('production_issue')
    expect(key('ship the patch', prod)).toBe('production_issue')
    expect(key('deploy it', prod)).toBe('production_issue')
    expect(key('merge the fix', { origin: 'chat' })).toBeNull()
    expect(key('add a test for the null case', prod)).toBeNull()
  })

  it('the refusal names the stop and points to the existing approval path', () => {
    const h = commandHardStop('pay the invoice')!
    expect(hardStopMessage(h)).toMatch(/Not sent: .*move money.*hard stop.*approval path it already has/)
  })
})

describe('commandHardStop — ordinary commands go straight through', () => {
  it.each([
    'What are you working on?',
    'Stop and summarise where you are',
    'Fix the deploy script so it waits for the build',
    'add a permissions check to the route',
    'fix the reset password flow',
    'move the payment button to the left',
    'create a token counter for the chat',
    'look up the DNS docs and write a summary',
    'run the tests and push the branch',
    'open the PR when CI is green',
    'merge main into your branch and fix the conflicts',
  ])('%s', text => {
    expect(commandHardStop(text)).toBeNull()
  })
})
