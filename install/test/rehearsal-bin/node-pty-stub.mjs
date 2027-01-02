// Rehearsal only (install/test/rehearsal-bin/docker): the helper scripts import
// modules that pull in node-pty, which needs a native build a CI runner or a
// sandbox may not have. They never open a terminal, so node-pty is replaced by
// an empty stand-in. Loaded with `node --import`.
import { register } from 'node:module'
const stub = 'data:text/javascript,export const spawn = () => { throw new Error("node-pty is stubbed in the rehearsal") }; export default { spawn };'
register('data:text/javascript,' + encodeURIComponent(
  `export async function resolve(s, c, next) { return s === 'node-pty' ? { url: ${JSON.stringify(stub)}, shortCircuit: true } : next(s, c) }`,
))
