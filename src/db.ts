import { type ColumnType, type Generated, Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { env } from './env.ts'

type Geografia = ColumnType<never, string, string>
type Data = ColumnType<Date, Date | string | undefined, Date | string>
type DataNula = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>

export type StatusDesaparecimento = 'ativo' | 'encontrado' | 'expirado' | 'removido'

export interface Banco {
  usuarios: { id: string; nome: string; papel: Generated<'usuario' | 'admin'>; alerta_email: Generated<boolean>; criado_em: Data }
  consentimentos_lgpd: { id: Generated<string>; usuario_id: string; versao_termo: string; aceito_em: Data }
  enderecos_usuario: {
    id: Generated<string>
    usuario_id: string
    cep: string
    logradouro: string
    numero: string
    complemento: string | null
    bairro: string
    cidade: string
    uf: string
    localizacao: Geografia
    geocodificado_em: Data
  }
  dispositivos: { id: Generated<string>; usuario_id: string; expo_push_token: string; ativo: Generated<boolean>; criado_em: Data }
  pets: {
    id: Generated<string>
    tutor_id: string
    nome: string
    especie: string
    porte: string
    cor: string
    descricao: string
    criado_em: Data
  }
  pet_fotos: { id: Generated<string>; pet_id: string; caminho_storage: string; ordem: number }
  desaparecimentos: {
    id: Generated<string>
    pet_id: string
    tutor_id: string
    local_real: Geografia
    centro_publico: Geografia
    raio_atual_m: Generated<number>
    raio_max_m: Generated<number>
    passo_m: Generated<number>
    intervalo_expansao_min: Generated<number>
    proxima_expansao_em: DataNula
    status: Generated<StatusDesaparecimento>
    criado_em: Data
    expira_em: Data
    encerrado_em: DataNula
    removido_por: string | null
  }
  avistamentos: {
    id: Generated<string>
    desaparecimento_id: string
    autor_id: string
    local: Geografia
    observacao: string | null
    criado_em: Data
    tutor_avisado_push_em: DataNula
    tutor_avisado_email_em: DataNula
  }
  ondas_alerta: { id: Generated<string>; desaparecimento_id: string; numero: number; raio_m: number; executada_em: Data }
  alertas_destinatarios: { id: Generated<string>; onda_id: string; usuario_id: string; enviado_em: Data }
  envios_push: {
    id: Generated<string>
    destinatario_id: string
    dispositivo_id: string
    expo_ticket_id: string | null
    status: string
    enviado_em: Data
  }
  envios_email: { id: Generated<string>; destinatario_id: string; resend_email_id: string | null; status: string; enviado_em: Data }
  registros_login: { id: Generated<string>; usuario_id: string; dispositivo_id: string | null; ocorrido_em: Data }
  registros_acesso: { id: Generated<string>; usuario_id: string; ocorrido_em: Data }
  execucoes_tarefa: {
    id: Generated<string>
    iniciada_em: Data
    finalizada_em: DataNula
    raios_expandidos: Generated<number>
    ondas_criadas: Generated<number>
    desaparecimentos_expirados: Generated<number>
    erro: string | null
  }
}

const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 })
// Sem este ouvinte, uma conexão ociosa derrubada pelo servidor encerra o processo.
pool.on('error', (e) => console.error('conexão com o banco', e))

export const db = new Kysely<Banco>({ dialect: new PostgresDialect({ pool }) })

export type Ponto = { lat: number; lng: number }

export const geografia = (p: Ponto) => sql<string>`st_setsrid(st_makepoint(${p.lng}, ${p.lat}), 4326)::geography`

export const comoPonto = (coluna: string) =>
  sql<Ponto>`json_build_object('lat', st_y(${sql.ref(coluna)}::geometry), 'lng', st_x(${sql.ref(coluna)}::geometry))`
