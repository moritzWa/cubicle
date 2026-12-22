/** Provisioning installs the Chromium policy that keeps session cookies in the profile (and so in a saved identity). */
import { test, expect } from 'bun:test'
import { provisionCua } from '../src/backend/provision-cua'
import type { Transport } from '../src/backend/types'

test('provisioning writes RestoreOnStartup=1 into the managed policy, next to the existing settings', async () => {
  const files = new Map<string, string>()
  const cmds: string[] = []
  const t = {
    id: 'x',
    home: '/home/cua',
    display: ':1',
    sh: async (cmd: string) => {
      cmds.push(cmd)
      if (cmd.includes('--version')) return '156.0.8078.159\n'
      if (cmd.includes('PROVISIONED')) return 'PROVISIONED'
      return ''
    },
    writeFile: async (p: string, d: any) => void files.set(p, typeof d === 'string' ? d : new TextDecoder().decode(d)),
  } as unknown as Transport
  await provisionCua(t)
  const policy = JSON.parse(files.get('/tmp/cubicle-policy.json')!)
  expect(policy.RestoreOnStartup).toBe(1)
  expect(policy.PasswordManagerEnabled).toBe(false)
  expect(cmds.join('\n')).toContain('/etc/chromium/policies/managed/cubicle.json')
})
