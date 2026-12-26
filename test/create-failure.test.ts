import { test, expect } from 'bun:test'
import { setup } from './helpers'

test('a create that left no VM does not keep the name', async () => {
  const { svc, fake, agent } = setup()
  const a = agent('agent-a')
  const create = fake.create.bind(fake)
  fake.create = async () => {
    throw new Error('booted but SSH never answered')
  }
  await expect(svc.create(a, 'box')).rejects.toThrow(/SSH never answered/)
  expect(svc.list(a)).toEqual([])
  fake.create = create
  expect((await svc.create(a, 'box')).name).toBe('box')
})
