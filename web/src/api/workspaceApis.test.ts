import { describe, expect, it, vi } from 'vitest'
import { createWorkspaceApis } from './workspaceApis'

describe('createWorkspaceApis diagnostics', () => {
  it('emits fixed PII-safe diagnostic events on auth and item mutations', async () => {
    const logged: string[] = []
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    })

    try {
      const apis = createWorkspaceApis({
        getSession: async () => ({ session: { id: '1', email: 'secret@example.com' } }) as never,
        signIn: async () =>
          ({ session: { id: '1', email: 'secret@example.com' }, sessionToken: '' }) as never,
        signOut: async () => ({}) as never,
        listItems: async (req: { afterId?: string }) =>
          (req.afterId === '1'
            ? {
                items: [
                  {
                    id: '2',
                    title: 'Second page item',
                    description: '',
                    createdAt: '2026-12-10T00:00:00Z',
                    updatedAt: '2026-12-10T00:00:00Z',
                  },
                ],
                nextAfterId: '',
              }
            : {
                items: [
                  {
                    id: '1',
                    title: 'First page item',
                    description: '',
                    createdAt: '2026-12-10T00:00:00Z',
                    updatedAt: '2026-12-10T00:00:00Z',
                  },
                ],
                nextAfterId: '1',
              }) as never,
        createItem: async () =>
          ({
            item: {
              id: '10',
              title: 'Confidential note',
              description: 'Private body',
              createdAt: '2026-12-10T00:00:00Z',
              updatedAt: '2026-12-10T00:00:00Z',
            },
          }) as never,
        updateItem: async () =>
          ({
            item: {
              id: '10',
              title: 'Updated secret',
              description: 'Private body',
              createdAt: '2026-12-10T00:00:00Z',
              updatedAt: '2026-12-10T00:00:00Z',
            },
          }) as never,
        deleteItem: async () => ({}) as never,
      })

      await apis.auth.signInWithPassword({ email: 'secret@example.com', password: 'secret-password' })
      const listed = await apis.items.list()
      expect(listed.map((entry) => entry.title)).toEqual(['First page item', 'Second page item'])
      await apis.items.create({ title: 'Confidential note', description: 'Private body' })
      await apis.items.update('10', { title: 'Updated secret', description: 'Private body' })
      await apis.items.delete('10')
      await apis.auth.signOut()

      expect(logged).toEqual([
        '[kankal] auth.signed_in',
        '[kankal] items.created',
        '[kankal] items.updated',
        '[kankal] items.deleted',
        '[kankal] auth.signed_out',
      ])
      const combined = logged.join('\n')
      expect(combined).not.toContain('secret@example.com')
      expect(combined).not.toContain('Confidential')
    } finally {
      spy.mockRestore()
    }
  })
})
