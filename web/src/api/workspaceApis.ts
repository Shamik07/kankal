import { Code, ConnectError, createClient } from '@connectrpc/connect'
import { createGrpcWebTransport } from '@connectrpc/connect-web'
import { WorkspaceService } from './gen/kankal/workspace/v1/workspace_pb'
import { ApiError, type Item, type Session } from './types'
import type { AppServices } from '@/app/app-context'
import { record } from '@/diagnostics/diagnostics'

type WorkspaceClient = Pick<
  ReturnType<typeof createClient<typeof WorkspaceService>>,
  'getSession' | 'signIn' | 'signOut' | 'listItems' | 'createItem' | 'updateItem' | 'deleteItem'
>

function defaultClient(): WorkspaceClient {
  return createClient(
    WorkspaceService,
    createGrpcWebTransport({ baseUrl: window.location.origin }),
  )
}

function required<T>(value: T | undefined): T {
  if (!value) throw new Error('Incomplete response')
  return value
}

function mapError(error: unknown): never {
  if (error instanceof ConnectError) {
    if (error.code === Code.Unauthenticated) throw new ApiError('AUTH_REQUIRED')
    if (error.code === Code.NotFound) throw new ApiError('ITEM_NOT_FOUND')
  }
  throw error
}

export function createWorkspaceApis(client: WorkspaceClient = defaultClient()): AppServices {
  return {
    auth: {
      async getSession(): Promise<Session | null> {
        try {
          return required((await client.getSession({})).session)
        } catch (error) {
          if (error instanceof ConnectError && error.code === Code.Unauthenticated) return null
          throw error
        }
      },
      async signInWithPassword(input): Promise<Session> {
        try {
          const session = required((await client.signIn(input)).session)
          record('auth.signed_in')
          return session
        } catch (error) {
          if (error instanceof ConnectError && error.code === Code.Unauthenticated) {
            throw new ApiError('INVALID_CREDENTIALS')
          }
          throw error
        }
      },
      async signOut() {
        try {
          await client.signOut({})
          record('auth.signed_out')
        } catch (error) {
          mapError(error)
        }
      },
    },
    items: {
      async list(): Promise<Item[]> {
        try {
          const collected: Item[] = []
          let afterId = ''
          let hasMore = false
          for (let page = 0; page < 10; page += 1) {
            const response = await client.listItems({ limit: 100, afterId })
            collected.push(...response.items)
            const next = response.nextAfterId.trim()
            if (!next || response.items.length === 0 || next === afterId) {
              hasMore = false
              break
            }
            afterId = next
            hasMore = true
          }
          if (hasMore) {
            throw new Error('ITEM_LIST_TRUNCATED')
          }
          return collected
        } catch (error) {
          return mapError(error)
        }
      },
      async create(input): Promise<Item> {
        try {
          const item = required((await client.createItem(input)).item)
          record('items.created')
          return item
        } catch (error) {
          return mapError(error)
        }
      },
      async update(id, input): Promise<Item> {
        try {
          const item = required((await client.updateItem({ id, ...input })).item)
          record('items.updated')
          return item
        } catch (error) {
          return mapError(error)
        }
      },
      async delete(id) {
        try {
          await client.deleteItem({ id })
          record('items.deleted')
        } catch (error) {
          mapError(error)
        }
      },
    },
  }
}
