import { AlertCircle, Inbox } from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'

type LoadingStateProps = {
  label?: string
}

export function LoadingState({ label = 'Loading' }: LoadingStateProps) {
  return (
    <div className="@container skeleton-surface" aria-busy="true">
      <p className="sr-only" role="status" aria-live="polite">
        {label}
      </p>
      <div className="grid gap-4 @xl:grid-cols-2 @4xl:grid-cols-3" aria-hidden="true" inert>
        {[0, 1, 2].map((index) => (
          <Card
            key={index}
            className={
              index === 0
                ? 'flex flex-col'
                : index === 1
                  ? 'hidden flex-col @xl:flex'
                  : 'hidden flex-col @4xl:flex'
            }
          >
            <CardHeader className="space-y-2">
              <div className="skeleton-bar h-5 w-3/5 rounded-md" />
              <div className="skeleton-bar h-3.5 w-1/3 rounded-md" />
            </CardHeader>
            <CardContent className="flex flex-1 flex-col justify-between gap-6">
              <div className="space-y-2">
                <div className="skeleton-bar h-3.5 w-full rounded-md" />
                <div className="skeleton-bar h-3.5 w-4/5 rounded-md" />
              </div>
              <div className="flex justify-end gap-2">
                <div className="skeleton-bar h-8 w-16 rounded-md" />
                <div className="skeleton-bar h-8 w-16 rounded-md" />
              </div>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  )
}

type EmptyStateProps = {
  title: string
  description: string
  action?: { label: string; onClick: () => void }
}

export function EmptyState({ title, description, action }: EmptyStateProps) {
  return (
    <div className="flex min-h-52 flex-col items-center justify-center rounded-xl border border-dashed bg-card px-6 py-10 text-center">
      <span className="mb-4 flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Inbox className="size-5" aria-hidden="true" />
      </span>
      <h3 className="text-sm font-semibold">{title}</h3>
      <p className="mt-1 max-w-sm text-sm leading-6 text-muted-foreground">{description}</p>
      {action && (
        <Button className="mt-5" size="sm" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  )
}

type ErrorStateProps = {
  title?: string
  description: string
  onRetry?: () => void
}

export function ErrorState({
  title = 'Something went wrong',
  description,
  onRetry,
}: ErrorStateProps) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertCircle className="size-4" aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>{description}</span>
        {onRetry && (
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )}
      </AlertDescription>
    </Alert>
  )
}
