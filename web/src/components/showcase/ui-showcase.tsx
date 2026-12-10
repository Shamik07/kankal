import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeft, ArrowUpRight, Check, CircleHelp } from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { EmptyState, ErrorState, LoadingState } from '@/components/shared/async-state'

type SchemeChoice = 'system' | 'light' | 'dark'

function readInitialScheme(): SchemeChoice {
  try {
    const stored = localStorage.getItem('color-scheme')
    if (stored === 'light' || stored === 'dark') return stored
  } catch {}
  return 'system'
}

function applyScheme(choice: SchemeChoice) {
  const freeze = document.createElement('style')
  freeze.textContent = '*,*::before,*::after{transition:none!important}'
  document.head.appendChild(freeze)
  try {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
    if (choice === 'system') {
      if (meta) meta.content = 'light dark'
      delete document.documentElement.dataset.scheme
      try {
        localStorage.removeItem('color-scheme')
      } catch {}
    } else {
      if (meta) meta.content = choice
      document.documentElement.dataset.scheme = choice
      try {
        localStorage.setItem('color-scheme', choice)
      } catch {}
    }
    void document.documentElement.offsetHeight
  } finally {
    freeze.remove()
  }
}

export function UiShowcase() {
  const [feedback, setFeedback] = useState('')
  const [retryAttempted, setRetryAttempted] = useState(false)
  const [scheme, setScheme] = useState<SchemeChoice>(() => readInitialScheme())

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'color-scheme') {
        const next: SchemeChoice =
          event.newValue === 'light' || event.newValue === 'dark' ? event.newValue : 'system'
        setScheme(next)
        applyScheme(next)
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  function selectScheme(next: SchemeChoice) {
    setScheme(next)
    applyScheme(next)
  }

  function showDemoFeedback(action: 'create' | 'save') {
    setFeedback(
      action === 'create'
        ? 'Demo only: workspace creation is not connected, so nothing was created.'
        : 'Preview only: these details were not submitted or saved.',
    )
  }

  return (
    <main id="main-content" tabIndex={-1} className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-8 sm:py-12">
        <header className="flex flex-col gap-6 border-b pb-8 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-2xl">
            <h1 className="text-3xl font-semibold tracking-[-0.03em] sm:text-4xl">
              A calmer starting point.
            </h1>
            <p className="mt-2 max-w-xl text-base leading-7 text-muted-foreground">
              Accessible interface components and theme tokens ready for product screens.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Color scheme preview"
              className="inline-flex h-9 items-center rounded-lg bg-muted p-1"
            >
              {(
                [
                  ['system', 'System'],
                  ['light', 'Light'],
                  ['dark', 'Dark'],
                ] as const
              ).map(([option, label]) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={scheme === option}
                  onClick={() => selectScheme(option)}
                  className={
                    scheme === option
                      ? 'rounded-md border border-transparent bg-background px-2.5 py-1 text-sm font-medium text-foreground shadow-xs dark:border-input dark:bg-input/30'
                      : 'rounded-md border border-transparent px-2.5 py-1 text-sm font-medium text-muted-foreground hover:text-foreground'
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link to="/items">
                <ArrowLeft aria-hidden="true" />
                Workspace
              </Link>
            </Button>
          </div>
        </header>

        <div className="grid gap-12 py-8 lg:grid-cols-[minmax(0,1fr)_minmax(17rem,0.72fr)] lg:gap-16">
          <section aria-labelledby="form-heading">
            <div className="mb-6">
              <h2 id="form-heading" className="text-lg font-semibold tracking-tight">
                A clear, familiar form
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Labels stay visible and errors point toward a next step.
              </p>
            </div>
            <Card className="max-w-xl">
              <CardHeader className="border-b">
                <CardTitle>Workspace details</CardTitle>
                <CardDescription>Choose a name your team will recognize.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="workspace-name">Workspace name</Label>
                  <Input id="workspace-name" placeholder="For example, Northstar Studio" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="workspace-email">Your email</Label>
                  <Input id="workspace-email" type="email" placeholder="name@company.com" />
                  <p className="text-xs leading-5 text-muted-foreground">
                    Preview only. This email is not collected or used to sign in.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-2">
                  <Button onClick={() => showDemoFeedback('save')}>Preview save action</Button>
                  <Dialog>
                    <DialogTrigger asChild>
                      <Button variant="outline">
                        <CircleHelp aria-hidden="true" />
                        What happens next?
                      </Button>
                    </DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>Your workspace is ready to shape</DialogTitle>
                        <DialogDescription>
                          These controls are visual examples only. They do not submit or save
                          values. Connect them to your app&apos;s data service when you are ready.
                        </DialogDescription>
                      </DialogHeader>
                      <DialogFooter>
                        <DialogClose asChild>
                          <Button variant="outline">Got it</Button>
                        </DialogClose>
                      </DialogFooter>
                    </DialogContent>
                  </Dialog>
                </div>
                {feedback && (
                  <Alert role="status">
                    <AlertDescription>{feedback}</AlertDescription>
                  </Alert>
                )}
              </CardContent>
            </Card>
          </section>

          <section aria-labelledby="states-heading">
            <div className="mb-6">
              <h2 id="states-heading" className="text-lg font-semibold tracking-tight">
                Helpful feedback
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Keep people oriented through every step.
              </p>
            </div>
            <div className="space-y-3">
              <Alert>
                <Check aria-hidden="true" />
                <AlertTitle>Success state preview</AlertTitle>
                <AlertDescription>Use this pattern after a real action completes.</AlertDescription>
              </Alert>
              {retryAttempted ? (
                <Alert role="status">
                  <AlertTitle>Retry interaction previewed</AlertTitle>
                  <AlertDescription>
                    No items were loaded because this showcase is not connected to an item service.
                  </AlertDescription>
                </Alert>
              ) : (
                <ErrorState
                  title="Error state preview"
                  description="No item service is connected in this showcase."
                  onRetry={() => setRetryAttempted(true)}
                />
              )}
            </div>
            <div className="mt-8">
              <Tabs defaultValue="empty">
                <TabsList aria-label="Preview feedback states">
                  <TabsTrigger value="empty">Empty</TabsTrigger>
                  <TabsTrigger value="loading">Loading</TabsTrigger>
                </TabsList>
                <TabsContent value="empty" className="pt-4">
                  <EmptyState
                    title="Nothing here yet"
                    description="This preview shows where items can appear after you connect your data."
                    action={{
                      label: 'Preview create action',
                      onClick: () => showDemoFeedback('create'),
                    }}
                  />
                </TabsContent>
                <TabsContent value="loading" className="pt-4">
                  <LoadingState label="Loading your items" />
                </TabsContent>
              </Tabs>
            </div>
          </section>
        </div>

        <footer className="flex flex-col gap-3 border-t pt-6 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
          <span>Built for real flows, ready for your product.</span>
          <a
            className="inline-flex w-fit items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
            href="https://ui.shadcn.com/"
            target="_blank"
            rel="noreferrer"
          >
            Explore shadcn/ui <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </footer>
      </div>
    </main>
  )
}

export default UiShowcase
