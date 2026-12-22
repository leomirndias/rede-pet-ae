import { AuthError } from '@supabase/supabase-js'
import { type Request, Router } from 'express'
import { z } from 'zod'
import { autenticar, usuarioDe } from '../autenticacao.ts'
import { db } from '../db.ts'
import { ErroHttp } from '../erros.ts'
import { novoCliente, supabase } from '../supabase.ts'

export const rotasAuth = Router()

const credenciais = z.object({
  email: z.email('E-mail inválido.').trim().toLowerCase(),
  senha: z.string().min(8, 'A senha precisa ter pelo menos 8 caracteres.').max(72, 'A senha pode ter até 72 caracteres.'),
})
const cadastro = credenciais.extend({ nome: z.string().trim().min(2, 'Informe seu nome.').max(80) })
const login = z.object({ email: z.string().trim().toLowerCase(), senha: z.string(), expo_push_token: z.string().optional() })

function traduzir(erro: AuthError): Error {
  if (erro.code === 'invalid_credentials') return new ErroHttp(401, 'E-mail ou senha incorretos.')
  if (erro.code === 'email_exists' || erro.code === 'user_already_exists') return new ErroHttp(409, 'Já existe uma conta com este e-mail.')
  if (erro.code === 'weak_password') return new ErroHttp(400, 'Escolha uma senha mais forte.')
  if (erro.status === 429) return new ErroHttp(429, 'Muitas tentativas. Aguarde alguns minutos.')
  return erro
}

const tokens = (s: { access_token: string; refresh_token: string; expires_at?: number }) => ({
  access_token: s.access_token,
  refresh_token: s.refresh_token,
  expira_em: s.expires_at,
})

async function entrar(req: Request) {
  const { email, senha, expo_push_token } = login.parse(req.body)
  const { data, error } = await novoCliente().auth.signInWithPassword({ email, password: senha })
  if (error) throw traduzir(error)
  const aparelho = expo_push_token
    ? await db
        .selectFrom('dispositivos')
        .select('id')
        .where('expo_push_token', '=', expo_push_token)
        .where('usuario_id', '=', data.user.id)
        .executeTakeFirst()
    : undefined
  await db.insertInto('registros_login').values({ usuario_id: data.user.id, dispositivo_id: aparelho?.id ?? null }).execute()
  return tokens(data.session)
}

rotasAuth.post('/cadastro', async (req, res) => {
  const { nome, email, senha } = cadastro.parse(req.body)
  // shortcut: o e-mail não é verificado (não há tela para isso no MVP); exigir confirmação antes de abrir ao público.
  const { data, error } = await supabase.auth.admin.createUser({ email, password: senha, email_confirm: true })
  if (error) throw traduzir(error)
  try {
    await db.insertInto('usuarios').values({ id: data.user.id, nome }).execute()
  } catch (e) {
    await supabase.auth.admin.deleteUser(data.user.id)
    throw e
  }
  res.status(201).json(await entrar(req))
})

rotasAuth.post('/login', async (req, res) => {
  res.json(await entrar(req))
})

rotasAuth.post('/renovar', async (req, res) => {
  const { refresh_token } = z.object({ refresh_token: z.string().min(1) }).parse(req.body)
  const { data, error } = await novoCliente().auth.refreshSession({ refresh_token })
  // Só um 4xx quer dizer token inválido; numa falha do serviço o app deve manter a sessão e tentar depois.
  const recusado = error?.status && error.status >= 400 && error.status < 500 && error.status !== 429
  if (error && !recusado) throw traduzir(error)
  if (!data.session) throw new ErroHttp(401, 'Sua sessão expirou. Entre novamente.')
  res.json(tokens(data.session))
})

rotasAuth.post('/sair', autenticar, async (req, res) => {
  const { expo_push_token } = z.object({ expo_push_token: z.string().optional() }).parse(req.body ?? {})
  const { id, token } = usuarioDe(req)
  if (expo_push_token) {
    await db
      .updateTable('dispositivos')
      .set({ ativo: false })
      .where('expo_push_token', '=', expo_push_token)
      .where('usuario_id', '=', id)
      .execute()
  }
  const { error } = await supabase.auth.admin.signOut(token, 'local')
  if (error) throw traduzir(error)
  res.status(204).end()
})
