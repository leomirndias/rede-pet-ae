import { z } from 'zod'

const vazioViraAusente = (v: unknown) => (v === '' ? undefined : v)
const opcional = z.preprocess(vazioViraAusente, z.string().optional())

export const env = z
  .object({
    PORT: z.coerce.number().default(3333),
    API_URL_PUBLICA: z.url(),
    DATABASE_URL: z.string().min(1),
    SUPABASE_URL: z.url(),
    SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
    JOBS_SEGREDO: z.string().min(24),
    // Trocáveis sem publicar código, como a política de uso do Nominatim exige.
    NOMINATIM_URL: z.url().default('https://nominatim.openstreetmap.org'),
    NOMINATIM_USER_AGENT: z.string().min(1).default('RedePet/0.1 (br.com.redepet.ae2)'),
    RESEND_API_KEY: opcional,
    EMAIL_REMETENTE: opcional,
    // Permite publicar com intervalo de expansão curto (sessão piloto).
    MODO_DEMONSTRACAO: z.stringbool().default(false),
    // Só para abrir o app no navegador; o app Android não precisa de CORS.
    CORS_ORIGEM: opcional,
  })
  .parse(process.env)
