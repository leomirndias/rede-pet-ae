import type { Request, RequestHandler } from 'express'
import { sql } from 'kysely'
import { db } from './db.ts'
import { ErroHttp } from './erros.ts'
import { supabase } from './supabase.ts'

export const VERSAO_TERMO = '1.0'

type Usuario = { id: string; email: string; token: string; papel: 'usuario' | 'admin'; consentiu: boolean }

declare global {
  namespace Express {
    interface Request {
      usuario?: Usuario
    }
  }
}

export const usuarioDe = (req: Request): Usuario => {
  if (!req.usuario) throw new ErroHttp(401, 'Entre na sua conta para continuar.')
  return req.usuario
}

export const autenticar: RequestHandler = async (req, _res, next) => {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
  const claims = token && (await supabase.auth.getClaims(token).catch(() => null))?.data?.claims
  // O token continua válido por um tempo depois da exclusão da conta: a linha em usuarios é quem decide.
  const linha =
    claims &&
    (await db
      .selectFrom('usuarios')
      .select(['id', 'papel'])
      .select(
        sql<boolean>`exists (select 1 from consentimentos_lgpd c where c.usuario_id = usuarios.id and c.versao_termo = ${VERSAO_TERMO})`.as('consentiu'),
      )
      .where('id', '=', claims.sub)
      .executeTakeFirst())
  if (!linha) throw new ErroHttp(401, 'Sua sessão expirou. Entre novamente.')
  req.usuario = { ...linha, email: claims.email ?? '', token }
  next()
}

export const exigirConsentimento: RequestHandler = (req, _res, next) => {
  if (!usuarioDe(req).consentiu) throw new ErroHttp(403, 'Aceite o termo de privacidade para continuar.')
  next()
}

export const exigirAdmin: RequestHandler = (req, _res, next) => {
  if (usuarioDe(req).papel !== 'admin') throw new ErroHttp(403, 'Acesso restrito à administração.')
  next()
}
