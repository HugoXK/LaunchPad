import { createFileRoute } from '@tanstack/react-router'
import { DeliveryEfficiency } from '@/features/community/delivery'

export const Route = createFileRoute('/_authenticated/delivery')({
  component: DeliveryEfficiency,
})
