import { randomUUID } from 'node:crypto'
import { type RequestHandler, Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { sql } from 'kysely'
import { z } from 'zod'
import { avisarTutor, criarOnda, enviarOnda } from '../alertas.ts'
import { usuarioDe } from '../autenticacao.ts'
import { comoPonto, db, geografia, type Ponto } from '../db.ts'
import { env } from '../env.ts'
import { ErroHttp } from '../erros.ts'
import { apagarFotos, assinarFotos, gravarFotos, limparFoto, receberFotos } from '../fotos.ts'

export const rotasDesaparecimentos = Router()

const RAIO_INICIAL_M = 1000
const RAIO_BUSCA_M = 20_000

// Sem isto, z.coerce transformaria '' e null em 0, um ponto válido no Golfo da Guiné.
const coordenada = (max: number) =>
  z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number('Marque o local no mapa.').min(-max).max(max))
const ponto = z.object({ lat: coordenada(90), lng: coordenada(180) })

const idDe = (v: unknown) => {
  const id = z.uuid().safeParse(v)
  if (!id.success) throw new ErroHttp(404, 'Desaparecimento não encontrado.')
  return id.data
}

// Publicar e avistar disparam mensagens para outras pessoas: limite por conta.
const limitarEnvios: RequestHandler = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  keyGenerator: (req) => usuarioDe(req).id,
  handler: () => {
    throw new ErroHttp(429, 'Você fez muitos registros em pouco tempo. Tente mais tarde.')
  },
})

const publicacao = ponto.extend({
  nome: z.string().trim().min(1, 'Informe o nome do animal.').max(60),
  especie: z.enum(['cachorro', 'gato', 'outro'], 'Escolha a espécie.'),
  porte: z.enum(['pequeno', 'medio', 'grande'], 'Escolha o porte.'),
  cor: z.string().trim().min(1, 'Informe a cor.').max(60),
  descricao: z.string().trim().min(1, 'Descreva o animal.').max(1000),
  intervalo_expansao_min: z.coerce.number().int().min(5).max(1440).optional(),
})

rotasDesaparecimentos.post('/desaparecimentos', limitarEnvios, receberFotos, async (req, res) => {
  const { lat, lng, intervalo_expansao_min, ...pet } = publicacao.parse(req.body)
  if (intervalo_expansao_min && !env.MODO_DEMONSTRACAO) throw new ErroHttp(400, 'O intervalo só pode ser alterado no modo de demonstração.')
  const enviadas = req.files as Express.Multer.File[] | undefined
  if (!enviadas?.length) throw new ErroHttp(400, 'Envie pelo menos uma foto.')

  const tutor_id = usuarioDe(req).id
  const pet_id = randomUUID()
  const caminhos = await gravarFotos(pet_id, await Promise.all(enviadas.map((f) => limparFoto(f.buffer))))
  const real = geografia({ lat, lng })
  const intervalo = intervalo_expansao_min ?? 1440
  try {
    const criado = await db.transaction().execute(async (trx) => {
      await trx.insertInto('pets').values({ id: pet_id, tutor_id, ...pet }).execute()
      await trx.insertInto('pet_fotos').values(caminhos.map((caminho_storage, ordem) => ({ pet_id, caminho_storage, ordem }))).execute()
      const { id } = await trx
        .insertInto('desaparecimentos')
        .values({
          pet_id,
          tutor_id,
          local_real: real,
          // Sorteado uma única vez: sortear a cada consulta permitiria achar o ponto real cruzando respostas.
          centro_publico: sql<string>`st_project(${real}, sqrt(random()) * ${RAIO_INICIAL_M * 0.4}::float8, random() * 2 * pi())`,
          raio_atual_m: RAIO_INICIAL_M,
          intervalo_expansao_min: intervalo,
          proxima_expansao_em: sql<Date>`now() + make_interval(mins => ${intervalo}::int)`,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return { id, ondaId: await criarOnda(trx, id, 1, RAIO_INICIAL_M) }
    })
    if (criado.ondaId) await enviarOnda(criado.ondaId)
    res.status(201).json({ id: criado.id })
  } catch (e) {
    await apagarFotos(caminhos).catch((falha) => console.error('fotos órfãs', caminhos, falha))
    throw e
  }
})

/** Só campos que qualquer pessoa pode ver: local_real nunca entra aqui. */
const consultaPublica = () =>
  db
    .selectFrom('desaparecimentos as d')
    .innerJoin('pets as p', 'p.id', 'd.pet_id')
    .select(['d.id', 'd.status', 'd.raio_atual_m', 'd.criado_em', 'd.encerrado_em', 'p.nome', 'p.especie', 'p.porte', 'p.cor', 'p.descricao'])
    .select(comoPonto('d.centro_publico').as('centro'))
    .select(
      sql<string[]>`array(select f.caminho_storage from pet_fotos f where f.pet_id = p.id order by f.ordem)`.as('fotos'),
    )

async function comFotos<T extends { fotos: string[] }>(linhas: T[]): Promise<T[]> {
  const urls = await assinarFotos(linhas.flatMap((l) => l.fotos))
  return linhas.map((l) => ({ ...l, fotos: l.fotos.flatMap((c) => urls.get(c) ?? []) }))
}

rotasDesaparecimentos.get('/desaparecimentos', async (req, res) => {
  const aqui = geografia(ponto.parse(req.query))
  // A distância sai sempre do centro público: usar o ponto real entregaria sua posição por tentativa.
  const linhas = await consultaPublica()
    .select(sql<number>`round(st_distance(d.centro_publico, ${aqui}))`.as('distancia_m'))
    .where('d.status', '=', 'ativo')
    .where(sql<boolean>`st_dwithin(d.centro_publico, ${aqui}, ${RAIO_BUSCA_M})`)
    .orderBy('distancia_m')
    .limit(100)
    .execute()
  res.json(await comFotos(linhas))
})

rotasDesaparecimentos.get('/me/desaparecimentos', async (req, res) => {
  const linhas = await consultaPublica()
    .select((eb) =>
      eb
        .selectFrom('avistamentos as a')
        .select(sql<number>`count(*)::int`.as('n'))
        .whereRef('a.desaparecimento_id', '=', 'd.id')
        .as('avistamentos'),
    )
    .where('d.tutor_id', '=', usuarioDe(req).id)
    .orderBy('d.criado_em', 'desc')
    .execute()
  res.json(await comFotos(linhas))
})

rotasDesaparecimentos.get('/desaparecimentos/:id', async (req, res) => {
  const { id: usuarioId, papel } = usuarioDe(req)
  const linha = await consultaPublica().select('d.tutor_id').where('d.id', '=', idDe(req.params.id)).executeTakeFirst()
  const sou_tutor = linha?.tutor_id === usuarioId
  if (!linha || (linha.status === 'removido' && !sou_tutor && papel !== 'admin')) throw new ErroHttp(404, 'Desaparecimento não encontrado.')
  const { tutor_id: _, ...publico } = linha
  const [detalhe] = await comFotos([publico])
  const avistamentos = sou_tutor
    ? await db
        .selectFrom('avistamentos')
        .select(['id', 'observacao', 'criado_em', comoPonto('local').as('ponto')])
        .where('desaparecimento_id', '=', linha.id)
        .orderBy('criado_em', 'desc')
        .execute()
    : undefined
  res.json({ ...detalhe, sou_tutor, avistamentos })
})

rotasDesaparecimentos.patch('/desaparecimentos/:id/encontrado', async (req, res) => {
  const r = await db
    .updateTable('desaparecimentos')
    .set({ status: 'encontrado', encerrado_em: sql`now()`, proxima_expansao_em: null })
    .where('id', '=', idDe(req.params.id))
    .where('tutor_id', '=', usuarioDe(req).id)
    // Um caso expirado ainda pode ter final feliz; um removido pela moderação, não.
    .where('status', 'in', ['ativo', 'expirado'])
    .executeTakeFirst()
  if (!r.numUpdatedRows) throw new ErroHttp(404, 'Não há desaparecimento seu em aberto com este código.')
  res.status(204).end()
})

rotasDesaparecimentos.post('/desaparecimentos/:id/avistamentos', limitarEnvios, async (req, res) => {
  const desaparecimento_id = idDe(req.params.id)
  const { observacao, ...local } = ponto.extend({ observacao: z.string().trim().max(500).optional() }).parse(req.body)
  const aberto = await db
    .selectFrom('desaparecimentos')
    .select('id')
    .where('id', '=', desaparecimento_id)
    .where('status', '=', 'ativo')
    .executeTakeFirst()
  if (!aberto) throw new ErroHttp(404, 'Esta busca já foi encerrada.')
  const { id } = await db
    .insertInto('avistamentos')
    .values({ desaparecimento_id, autor_id: usuarioDe(req).id, local: geografia(local as Ponto), observacao: observacao || null })
    .returning('id')
    .executeTakeFirstOrThrow()
  await avisarTutor(id, desaparecimento_id)
  res.status(201).json({ id })
})
