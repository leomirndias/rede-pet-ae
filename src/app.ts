import cors from 'cors'
import express, { type RequestHandler } from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import { z } from 'zod'
import { expandirRaios } from './alertas.ts'
import { autenticar, exigirAdmin, exigirConsentimento } from './autenticacao.ts'
import { db } from './db.ts'
import { consultarCep } from './endereco.ts'
import { assinaturaConfere, iguais } from './envios.ts'
import { env } from './env.ts'
import { ErroHttp, tratarErros } from './erros.ts'
import { rotasAdmin } from './rotas/admin.ts'
import { rotasAuth } from './rotas/auth.ts'
import { rotasDesaparecimentos } from './rotas/desaparecimentos.ts'
import { rotasMe } from './rotas/me.ts'

const limite = (windowMs: number, limit: number, skipSuccessfulRequests = false): RequestHandler =>
  rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    handler: () => {
      throw new ErroHttp(429, 'Muitas tentativas. Aguarde alguns minutos.')
    },
  })

export const app = express()
app.set('trust proxy', 1) // a hospedagem fica atrás de um proxy
app.use(helmet())
app.use(cors({ origin: env.CORS_ORIGEM ?? false }))

app.get('/saude', (_req, res) => {
  res.json({ ok: true })
})

app.post('/jobs/expandir-raios', async (req, res) => {
  if (!iguais(req.get('x-jobs-segredo') ?? '', env.JOBS_SEGREDO)) throw new ErroHttp(401, 'Não autorizado.')
  res.json(await expandirRaios())
})

app.use(limite(60_000, 300))
app.use(express.json({ limit: '50kb' }))

// Link do rodapé dos e-mails. O GET só mostra o botão, porque leitores de e-mail abrem links sozinhos.
const pagina = (corpo: string) =>
  `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Rede Pet</title><body style="font:18px sans-serif;max-width:30em;margin:3em auto;padding:0 1em">${corpo}`
const pedidoDesativar = (query: unknown) => {
  const { u, t } = z.object({ u: z.uuid(), t: z.string() }).parse(query)
  if (!assinaturaConfere(u, t)) throw new ErroHttp(400, 'Link inválido.')
  return u
}
app
  .route('/email/desativar')
  .get((req, res) => {
    pedidoDesativar(req.query)
    res.send(pagina('<h1>Parar de receber alertas por e-mail?</h1><form method="post"><button style="font:inherit;padding:.6em 1.2em">Parar de receber</button></form>'))
  })
  .post(async (req, res) => {
    await db.updateTable('usuarios').set({ alerta_email: false }).where('id', '=', pedidoDesativar(req.query)).execute()
    res.send(pagina('<h1>Pronto.</h1><p>Você não vai mais receber alertas por e-mail. Para voltar a receber, ligue a opção no app.</p>'))
  })

app.use('/auth', limite(15 * 60_000, 50, true), rotasAuth)

app.use(autenticar)
app.get('/cep/:cep', async (req, res) => {
  const cep = z.string().regex(/^\d{8}$/, 'O CEP tem 8 números.').parse(req.params.cep)
  res.json(await consultarCep(cep))
})
app.use('/me', rotasMe)
app.use('/admin', exigirAdmin, rotasAdmin)
app.use(exigirConsentimento, rotasDesaparecimentos)

app.use(() => {
  throw new ErroHttp(404, 'Rota não encontrada.')
})
app.use(tratarErros)
