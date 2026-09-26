import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import type { Lead, Notification, QuickReply, StaffMember, TimelineItem } from './types';

export function useStaff(enabled = true) {
  return useQuery({
    queryKey: ['staff'],
    queryFn: () => api<{ items: StaffMember[] }>('/staff').then((r) => r.items),
    staleTime: 5 * 60_000,
    enabled,
  });
}

export function useQuickReplies(enabled = true) {
  return useQuery({
    queryKey: ['quick-replies'],
    queryFn: () => api<{ items: QuickReply[] }>('/quick-replies').then((r) => r.items),
    staleTime: 60_000,
    enabled,
  });
}

export function useLead(id: string | undefined) {
  return useQuery({
    queryKey: ['lead', id],
    queryFn: () => api<{ lead: Lead }>(`/leads/${id}`).then((r) => r.lead),
    enabled: Boolean(id),
  });
}

export function useTimeline(id: string | undefined) {
  return useQuery({
    queryKey: ['timeline', id],
    queryFn: () => api<{ items: TimelineItem[] }>(`/leads/${id}/timeline`).then((r) => r.items),
    enabled: Boolean(id),
  });
}

export function useNotifications() {
  return useQuery({
    queryKey: ['notifications'],
    queryFn: () => api<{ items: Notification[]; unread: number }>('/notifications'),
    refetchInterval: 120_000,
  });
}
