import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../config/env.js';
import { randomToken } from '../../lib/crypto.js';
import type { Channel } from '../leads/constants.js';
import { ChannelError, graphRequest } from './meta.client.js';

/**
 * Envío de mensajes por el canal original del paciente (HU02).
 * En CHANNELS_MODE=sandbox no se contacta a ningún proveedor: el mensaje queda
 * registrado como "simulado" para desarrollo, pruebas y demostraciones.
 */

export interface OutboundTarget {
  channel: Channel;
  kind: 'chat' | 'form' | 'email';
  externalId: string;
  email?: string | null;
}

export interface OutboundResult {
  externalId: string | null;
  status: 'sent' | 'simulated';
}

let mailer: Transporter | null = null;
function getMailer(): Transporter {
  if (!env.SMTP_HOST || !env.SMTP_FROM) throw new ChannelError('El canal web requiere configurar SMTP.', false);
  mailer ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    requireTLS: env.SMTP_PORT !== 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  });
  return mailer;
}

export async function sendText(target: OutboundTarget, text: string): Promise<OutboundResult> {
  if (target.kind === 'form') {
    throw new ChannelError('Este lead llegó por un formulario: no hay conversación a la cual responder.', false);
  }
  if (env.CHANNELS_MODE === 'sandbox') return { externalId: `sim_${randomToken(12)}`, status: 'simulated' };

  switch (target.channel) {
    case 'whatsapp': {
      const res = await graphRequest<{ messages?: Array<{ id: string }> }>(
        'POST',
        `/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
        {
          token: env.WHATSAPP_ACCESS_TOKEN,
          body: {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: target.externalId,
            type: 'text',
            text: { body: text, preview_url: true },
          },
        },
      );
      return { externalId: res.messages?.[0]?.id ?? null, status: 'sent' };
    }
    case 'facebook':
    case 'instagram': {
      const res = await graphRequest<{ message_id?: string }>('POST', '/me/messages', {
        token: env.META_PAGE_ACCESS_TOKEN,
        body: { recipient: { id: target.externalId }, messaging_type: 'RESPONSE', message: { text } },
      });
      return { externalId: res.message_id ?? null, status: 'sent' };
    }
    case 'web': {
      if (!target.email) throw new ChannelError('El lead no tiene correo registrado.', false);
      try {
        const info = await getMailer().sendMail({
          from: env.SMTP_FROM,
          to: target.email,
          subject: `Respuesta de ${env.CLINIC_NAME}`,
          text,
        });
        return { externalId: info.messageId ?? null, status: 'sent' };
      } catch (err) {
        if (err instanceof ChannelError) throw err;
        throw new ChannelError(`No se pudo enviar el correo: ${(err as Error).message}`, true);
      }
    }
  }
}

/**
 * Primer contacto por WhatsApp con un lead de formulario: fuera de la ventana
 * de 24 h, WhatsApp exige una plantilla aprobada por Meta.
 */
export async function sendWhatsappTemplate(toPhoneE164: string, firstName: string | null): Promise<OutboundResult> {
  if (env.CHANNELS_MODE === 'sandbox') return { externalId: `sim_${randomToken(12)}`, status: 'simulated' };
  if (!env.WHATSAPP_FIRST_CONTACT_TEMPLATE) {
    throw new ChannelError('Configura WHATSAPP_FIRST_CONTACT_TEMPLATE con una plantilla aprobada por Meta.', false);
  }
  const res = await graphRequest<{ messages?: Array<{ id: string }> }>('POST', `/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    token: env.WHATSAPP_ACCESS_TOKEN,
    body: {
      messaging_product: 'whatsapp',
      to: toPhoneE164.replace(/^\+/, ''),
      type: 'template',
      template: {
        name: env.WHATSAPP_FIRST_CONTACT_TEMPLATE,
        language: { code: env.WHATSAPP_TEMPLATE_LANGUAGE },
        components: firstName
          ? [{ type: 'body', parameters: [{ type: 'text', text: firstName.slice(0, 60) }] }]
          : undefined,
      },
    },
  });
  return { externalId: res.messages?.[0]?.id ?? null, status: 'sent' };
}
