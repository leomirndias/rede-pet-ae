import { Router } from 'express'
import { sql } from 'kysely'
import { z } from 'zod'
import { usuarioDe } from '../autenticacao.ts'
import { db } from '../db.ts'
import { ErroHttp } from '../erros.ts'

export const rotasAdmin = Router()

const ultimos = (tabela: 'registros_login' | 'registros_acesso') =>
  db
    // As duas tabelas têm as mesmas colunas usadas aqui; o cast evita a união que o Kysely não resolve.
    .selectFrom(`${tabela as 'registros_login'} as r`)
    .innerJoin('usuarios as u', 'u.id', 'r.usuario_id')
    .select(['r.id', 'u.nome', 'r.ocorrido_em'])
    .orderBy('r.ocorrido_em', 'desc')
    .limit(100)
    .execute()

const total = async (tabela: 'registros_login' | 'registros_acesso') =>
  (await db.selectFrom(tabela).select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow()).n

rotasAdmin.get('/acessos', async (_req, res) => {
  const [logins, acessos, total_logins, total_acessos] = await Promise.all([
    ultimos('registros_login'),
    ultimos('registros_acesso'),
    total('registros_login'),
    total('registros_acesso'),
  ])
  res.json({ logins, acessos, total_logins, total_acessos })
})

rotasAdmin.get('/execucoes', async (_req, res) => {
  res.json(await db.selectFrom('execucoes_tarefa').selectAll().orderBy('iniciada_em', 'desc').limit(100).execute())
})

rotasAdmin.delete('/desaparecimentos/:id', async (req, res) => {
  const id = z.uuid().safeParse(req.params.id)
  const r =
    id.success &&
    (await db
      .updateTable('desaparecimentos')
      .set({
        status: 'removido',
        encerrado_em: sql`coalesce(encerrado_em, now())`,
        proxima_expansao_em: null,
        removido_por: usuarioDe(req).id,
      })
      .where('id', '=', id.data)
      .where('status', '<>', 'removido')
      .executeTakeFirst())
  if (!r || !r.numUpdatedRows) throw new ErroHttp(404, 'Desaparecimento não encontrado.')
  res.status(204).end()
})
