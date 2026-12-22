import { Expo } from 'expo-server-sdk'
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { sql } from 'kysely'
import { z } from 'zod'
import { exigirConsentimento, usuarioDe, VERSAO_TERMO } from '../autenticacao.ts'
import { comoPonto, db, geografia } from '../db.ts'
import { geocodificar } from '../endereco.ts'
import { env } from '../env.ts'
import { ErroHttp } from '../erros.ts'
import { apagarFotos } from '../fotos.ts'
import { supabase } from '../supabase.ts'

export const rotasMe = Router()

rotasMe.get('/', async (req, res) => {
  const { id, email, consentiu } = usuarioDe(req)
  const [perfil, endereco] = await Promise.all([
    db.selectFrom('usuarios').select(['id', 'nome', 'papel', 'alerta_email']).where('id', '=', id).executeTakeFirstOrThrow(),
    db
      .selectFrom('enderecos_usuario')
      .select(['cep', 'logradouro', 'numero', 'complemento', 'bairro', 'cidade', 'uf', comoPonto('localizacao').as('ponto')])
      .where('usuario_id', '=', id)
      .executeTakeFirst(),
  ])
  res.json({ ...perfil, email, consentiu, endereco: endereco ?? null, modo_demonstracao: env.MODO_DEMONSTRACAO })
})

rotasMe.patch('/', async (req, res) => {
  const dados = z
    .object({ nome: z.string().trim().min(2, 'Informe seu nome.').max(80), alerta_email: z.boolean() })
    .partial()
    .refine((d) => Object.keys(d).length > 0, 'Nada para atualizar.')
    .parse(req.body)
  const perfil = await db
    .updateTable('usuarios')
    .set(dados)
    .where('id', '=', usuarioDe(req).id)
    .returning(['nome', 'alerta_email'])
    .executeTakeFirstOrThrow()
  res.json(perfil)
})

rotasMe.delete('/', async (req, res) => {
  const { id } = usuarioDe(req)
  const fotos = await db
    .selectFrom('pet_fotos as f')
    .innerJoin('pets as p', 'p.id', 'f.pet_id')
    .select('f.caminho_storage')
    .where('p.tutor_id', '=', id)
    .execute()
  // Fotos primeiro: se algo falhar aqui, a conta ainda existe e a pessoa pode tentar de novo.
  await apagarFotos(fotos.map((f) => f.caminho_storage))
  const { error } = await supabase.auth.admin.deleteUser(id) // o restante sai em cascata
  if (error) throw error
  res.status(204).end()
})

rotasMe.post('/consentimento', async (req, res) => {
  const { versao_termo } = z.object({ versao_termo: z.literal(VERSAO_TERMO, 'Atualize o app para ler a versão atual do termo.') }).parse(req.body)
  await db
    .insertInto('consentimentos_lgpd')
    .values({ usuario_id: usuarioDe(req).id, versao_termo })
    .onConflict((c) => c.doNothing())
    .execute()
  res.status(204).end()
})

rotasMe.post('/acesso', async (req, res) => {
  await db.insertInto('registros_acesso').values({ usuario_id: usuarioDe(req).id }).execute()
  res.status(204).end()
})

rotasMe.put('/dispositivo', async (req, res) => {
  const { expo_push_token } = z
    .object({ expo_push_token: z.string().refine((t) => Expo.isExpoPushToken(t), 'Token de notificação inválido.') })
    .parse(req.body)
  // O aparelho pertence a quem entrou por último nele.
  const dono = { usuario_id: usuarioDe(req).id, ativo: true }
  await db
    .insertInto('dispositivos')
    .values({ ...dono, expo_push_token })
    .onConflict((c) => c.column('expo_push_token').doUpdateSet(dono))
    .execute()
  res.status(204).end()
})

const endereco = z.object({
  cep: z.string().regex(/^\d{8}$/, 'O CEP tem 8 números.'),
  logradouro: z.string().trim().min(1, 'Informe a rua.').max(150),
  numero: z.string().trim().min(1, 'Informe o número.').max(20),
  complemento: z.string().trim().max(80).nullish().transform((v) => v || null),
  bairro: z.string().trim().min(1, 'Informe o bairro.').max(100),
  cidade: z.string().trim().min(1, 'Informe a cidade.').max(100),
  uf: z.string().regex(/^[A-Z]{2}$/, 'Informe a sigla do estado.'),
})

// O serviço de mapa é compartilhado e lento: uma conta não pode ocupar a fila de todos.
const limitarBuscas = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => usuarioDe(req).id,
  handler: () => {
    throw new ErroHttp(429, 'Você buscou muitos endereços em pouco tempo. Tente mais tarde.')
  },
})

// Só sugere o ponto. Quem grava é o PUT, depois que a pessoa confirma no mapa.
rotasMe.post('/endereco/localizar', exigirConsentimento, limitarBuscas, async (req, res) => {
  res.json(await geocodificar(endereco.parse(req.body)))
})

const enderecoConfirmado = endereco.extend({
  ponto: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }, 'Marque sua casa no mapa.'),
})

rotasMe.put('/endereco', exigirConsentimento, async (req, res) => {
  const { ponto, ...dados } = enderecoConfirmado.parse(req.body)
  const linha = { ...dados, localizacao: geografia(ponto), geocodificado_em: sql<Date>`now()` }
  await db
    .insertInto('enderecos_usuario')
    .values({ ...linha, usuario_id: usuarioDe(req).id })
    .onConflict((c) => c.column('usuario_id').doUpdateSet(linha))
    .execute()
  res.status(204).end()
})
