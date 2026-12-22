import { createClient } from '@supabase/supabase-js'
import { env } from './env.ts'

// Login e renovação guardam a sessão dentro do cliente: por isso usam um cliente novo a cada chamada.
export const novoCliente = () =>
  createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

export const supabase = novoCliente()
