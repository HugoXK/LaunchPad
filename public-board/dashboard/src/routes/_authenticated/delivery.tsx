import { createFileRoute } from '@tanstack/react-router'
import { DeliveryEfficiency } from '@/features/community/delivery'

type DeliverySearch = { repo?: string }

export const Route = createFileRoute('/_authenticated/delivery')({
  validateSearch: (search: Record<string, unknown>): DeliverySearch => ({
    repo: typeof search.repo === 'string' && search.repo ? search.repo : undefined,
  }),
  component: DeliveryRoute,
})

function DeliveryRoute() {
  const { repo } = Route.useSearch()
  return <DeliveryEfficiency initialRepo={repo} />
}
