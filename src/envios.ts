import { createHmac, timingSafeEqual } from 'node:crypto'
import { Expo } from 'expo-server-sdk'
import { Resend } from 'resend'
import { db } from './db.ts'
import { env } from './env.ts'

const expo = new Expo()
const resend = env.RESEND_API_KEY && env.EMAIL_REMETENTE ? new Resend(env.RESEND_API_KEY) : null

export type Envio = { status: string; id: string | null }
export type Push = { token: string; titulo: string; texto: string; desaparecimentoId: string }
export type Email = { usuarioId: string; para: string; assunto: string; html: string }

// shortcut: guarda só o ticket da Expo, sem consultar o recibo de entrega; ligar os recibos se precisar medir entrega.
/** Nunca lança: devolve o resultado de cada mensagem, na mesma ordem. */
export async function enviarPushes(mensagens: Push[]): Promise<Envio[]> {
  const prontas = mensagens.map((m) => ({
    to: m.token,
    title: m.titulo,
    body: m.texto,
    data: { desaparecimentoId: m.desaparecimentoId },
    sound: 'default',
    priority: 'high' as const,
    channelId: 'alertas',
  }))
  const envios: Envio[] = []
  const mortos: string[] = []
  for (const lote of expo.chunkPushNotifications(prontas)) {
    try {
      const tickets = await expo.sendPushNotificationsAsync(lote)
      tickets.forEach((t, i) => {
        if (t.status === 'ok') return envios.push({ status: 'ok', id: t.id })
        if (t.details?.error === 'DeviceNotRegistered') mortos.push(lote[i]!.to as string)
        envios.push({ status: t.details?.error ?? 'erro', id: null })
      })
    } catch (e) {
      console.error('Expo Push', e)
      envios.push(...lote.map(() => ({ status: 'erro', id: null })))
    }
  }
  if (mortos.length) {
    await db.updateTable('dispositivos').set({ ativo: false }).where('expo_push_token', 'in', mortos).execute()
  }
  return envios
}

const assinatura = (usuarioId: string) =>
  createHmac('sha256', env.JOBS_SEGREDO).update(`desativar-email:${usuarioId}`).digest('base64url')

export const linkDesativar = (usuarioId: string) =>
  `${env.API_URL_PUBLICA}/email/desativar?u=${usuarioId}&t=${assinatura(usuarioId)}`

export const assinaturaConfere = (usuarioId: string, recebida: string) => iguais(recebida, assinatura(usuarioId))

export function iguais(a: string, b: string) {
  const [x, y] = [Buffer.from(a), Buffer.from(b)]
  return x.length === y.length && timingSafeEqual(x, y)
}

export const escaparHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Nunca lança: devolve o resultado de cada mensagem, na mesma ordem. */
export async function enviarEmails(emails: Email[]): Promise<Envio[]> {
  if (!resend) return emails.map(() => ({ status: 'nao_configurado', id: null }))
  const envios: Envio[] = []
  for (let i = 0; i < emails.length; i += 100) {
    const lote = emails.slice(i, i + 100)
    try {
      const { data, error } = await resend.batch.send(
        lote.map((e) => ({
          from: env.EMAIL_REMETENTE!,
          to: e.para,
          subject: e.assunto,
          html: `<div style="font-family:sans-serif;font-size:16px;line-height:1.5;max-width:520px">${e.html}
            <p style="font-size:13px;color:#555">Você recebe este e-mail porque ligou os alertas por e-mail no Rede Pet.
            <a href="${linkDesativar(e.usuarioId)}">Parar de receber</a></p></div>`,
          headers: {
            'List-Unsubscribe': `<${linkDesativar(e.usuarioId)}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        })),
      )
      if (error) throw error
      envios.push(...lote.map((_, j) => ({ status: 'ok', id: data.data[j]?.id ?? null })))
    } catch (e) {
      console.error('Resend', e)
      envios.push(...lote.map(() => ({ status: 'erro', id: null })))
    }
  }
  return envios
}
