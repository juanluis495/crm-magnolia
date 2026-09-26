import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { useToast } from '../components/toast';
import type { ConversationSummary, Message, Notification } from '../lib/types';

/**
 * Conexión en tiempo real: los eventos del servidor actualizan la caché de
 * React Query, de modo que la bandeja y el tablero se refrescan solos (RNF6).
 */
export function useRealtime(): boolean {
  const qc = useQueryClient();
  const toast = useToast();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const socket = io({ path: '/socket.io', withCredentials: true, transports: ['websocket', 'polling'] });
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));

    socket.on('message:new', ({ conversation, message }: { conversation: ConversationSummary; message: Message }) => {
      qc.setQueryData<{ items: Message[]; olderCursor: string | null }>(['messages', conversation.id], (old) =>
        old && !old.items.some((m) => m.id === message.id) ? { ...old, items: [...old.items, message] } : old,
      );
      void qc.invalidateQueries({ queryKey: ['conversations'] });
      void qc.invalidateQueries({ queryKey: ['timeline', conversation.leadId] });
    });
    // Un adjunto terminó de descargarse (o fue rechazado) en un worker.
    socket.on('message:updated', ({ conversationId }: { conversationId: string }) => {
      void qc.invalidateQueries({ queryKey: ['messages', conversationId] });
      void qc.invalidateQueries({ queryKey: ['timeline'] });
    });
    socket.on('message:status', ({ conversationId }: { conversationId: string }) => {
      void qc.invalidateQueries({ queryKey: ['messages', conversationId] });
    });
    socket.on('conversation:read', () => void qc.invalidateQueries({ queryKey: ['conversations'] }));
    socket.on('lead:updated', ({ id }: { id: string }) => {
      void qc.invalidateQueries({ queryKey: ['board'] });
      void qc.invalidateQueries({ queryKey: ['leads'] });
      void qc.invalidateQueries({ queryKey: ['lead', id] });
      void qc.invalidateQueries({ queryKey: ['timeline', id] });
      void qc.invalidateQueries({ queryKey: ['conversations'] });
    });
    socket.on('notification:new', (n: Notification) => {
      void qc.invalidateQueries({ queryKey: ['notifications'] });
      toast({ tone: n.type.endsWith('failed') ? 'error' : 'info', title: n.title, body: n.body ?? undefined });
    });

    return () => {
      socket.disconnect();
    };
  }, [qc, toast]);

  return connected;
}
