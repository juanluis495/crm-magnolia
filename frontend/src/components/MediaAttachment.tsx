import { FileText, ImageOff, LoaderCircle } from 'lucide-react';
import type { MessageMedia } from '../lib/types';
import { cx } from './ui';

const STATUS_TEXT: Record<MessageMedia['status'], string> = {
  stored: 'Adjunto no disponible.',
  pending: 'Descargando adjunto…',
  too_large: 'Adjunto demasiado grande: no se guardó.',
  unsupported: 'Tipo de archivo no permitido: no se guardó.',
  failed: 'No se pudo descargar el adjunto.',
  unavailable: 'Adjunto no disponible (modo sandbox).',
  expired: 'Adjunto eliminado por la política de retención.',
};

function sizeLabel(bytes: number | null): string {
  if (!bytes) return '';
  return bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1).replace('.', ',')} MB`;
}

/**
 * Adjunto de un mensaje. El archivo se sirve desde /api/media/:id (mismo origen,
 * cookie de sesión, descifrado en el servidor y auditado); nunca desde la CDN de Meta.
 */
export function MediaAttachment({ media, inverted = false }: { media: MessageMedia; inverted?: boolean }) {
  if (media.status !== 'stored' || !media.mediaId) {
    return (
      <p className={cx('mb-1 flex items-center gap-1.5 text-xs', inverted ? 'text-brand-100' : 'text-stone-500')}>
        {media.status === 'pending' ? <LoaderCircle className="size-3.5 animate-spin" /> : <ImageOff className="size-3.5" />}
        {STATUS_TEXT[media.status]}
      </p>
    );
  }
  const src = `/api/media/${media.mediaId}`;
  const type = media.contentType ?? '';
  if (type.startsWith('image/')) {
    return (
      <a href={src} target="_blank" rel="noopener noreferrer" className="mb-1 block">
        <img src={src} alt="Imagen adjunta" loading="lazy" className="max-h-64 max-w-full rounded-lg bg-stone-100 object-contain" />
      </a>
    );
  }
  if (type.startsWith('audio/')) return <audio controls preload="none" src={src} className="mb-1 w-64 max-w-full" />;
  if (type.startsWith('video/')) return <video controls preload="none" src={src} className="mb-1 max-h-64 max-w-full rounded-lg" />;
  return (
    <a href={src} className={cx('mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs underline', inverted ? 'bg-brand-800' : 'bg-stone-100')}>
      <FileText className="size-4" /> Descargar documento {sizeLabel(media.sizeBytes)}
    </a>
  );
}
