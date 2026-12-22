create extension if not exists postgis with schema extensions;
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

set search_path = public, extensions;

-- Pessoas
create table usuarios (
  id uuid primary key references auth.users (id) on delete cascade,
  nome text not null,
  papel text not null default 'usuario' check (papel in ('usuario', 'admin')),
  alerta_email boolean not null default false,
  criado_em timestamptz not null default now()
);

create table consentimentos_lgpd (
  id uuid primary key default gen_random_uuid(),
  usuario_id uuid not null references usuarios on delete cascade,
  versao_termo text not null,
  aceito_em timestamptz not null default now(),
  unique (usuario_id, versao_termo)
);

create table enderecos_usuario (
  id uuid primary key default gen_random_uuid(),
  usuario_id uuid not null unique references usuarios on delete cascade,
  cep text not null check (cep ~ '^\d{8}$'),
  logradouro text not null,
  numero text not null,
  complemento text,
  bairro text not null,
  cidade text not null,
  uf text not null check (uf ~ '^[A-Z]{2}$'),
  localizacao geography(Point, 4326) not null,
  geocodificado_em timestamptz not null default now()
);
create index on enderecos_usuario using gist (localizacao);

create table dispositivos (
  id uuid primary key default gen_random_uuid(),
  usuario_id uuid not null references usuarios on delete cascade,
  expo_push_token text not null unique,
  ativo boolean not null default true,
  criado_em timestamptz not null default now()
);
create index on dispositivos (usuario_id);

-- Pets e desaparecimentos
create table pets (
  id uuid primary key default gen_random_uuid(),
  tutor_id uuid not null references usuarios on delete cascade,
  nome text not null,
  especie text not null check (especie in ('cachorro', 'gato', 'outro')),
  porte text not null check (porte in ('pequeno', 'medio', 'grande')),
  cor text not null,
  descricao text not null,
  criado_em timestamptz not null default now()
);
create index on pets (tutor_id);

create table pet_fotos (
  id uuid primary key default gen_random_uuid(),
  pet_id uuid not null references pets on delete cascade,
  caminho_storage text not null,
  ordem smallint not null,
  unique (pet_id, ordem)
);

create table desaparecimentos (
  id uuid primary key default gen_random_uuid(),
  pet_id uuid not null references pets on delete cascade,
  tutor_id uuid not null references usuarios on delete cascade,
  local_real geography(Point, 4326) not null, -- nunca sai da API
  centro_publico geography(Point, 4326) not null, -- deslocado, é o que o app recebe
  raio_atual_m integer not null default 1000,
  raio_max_m integer not null default 5000,
  passo_m integer not null default 500,
  intervalo_expansao_min integer not null default 1440 check (intervalo_expansao_min > 0),
  proxima_expansao_em timestamptz,
  status text not null default 'ativo' check (status in ('ativo', 'encontrado', 'expirado', 'removido')),
  criado_em timestamptz not null default now(),
  expira_em timestamptz not null default now() + interval '30 days',
  encerrado_em timestamptz,
  removido_por uuid references usuarios on delete set null,
  check (raio_atual_m <= raio_max_m),
  check (status = 'ativo' or proxima_expansao_em is null)
);
create index on desaparecimentos using gist (local_real);
create index on desaparecimentos using gist (centro_publico);
create index on desaparecimentos (status, proxima_expansao_em);
create index on desaparecimentos (pet_id);
create index on desaparecimentos (tutor_id);
create index on desaparecimentos (removido_por);

create table avistamentos (
  id uuid primary key default gen_random_uuid(),
  desaparecimento_id uuid not null references desaparecimentos on delete cascade,
  autor_id uuid not null references usuarios on delete cascade,
  local geography(Point, 4326) not null,
  observacao text,
  criado_em timestamptz not null default now(),
  tutor_avisado_push_em timestamptz,
  tutor_avisado_email_em timestamptz
);
create index on avistamentos (desaparecimento_id);
create index on avistamentos (autor_id);

-- Alertas
create table ondas_alerta (
  id uuid primary key default gen_random_uuid(),
  desaparecimento_id uuid not null references desaparecimentos on delete cascade,
  numero integer not null,
  raio_m integer not null,
  executada_em timestamptz not null default now(),
  unique (desaparecimento_id, numero)
);

create table alertas_destinatarios (
  id uuid primary key default gen_random_uuid(),
  onda_id uuid not null references ondas_alerta on delete cascade,
  usuario_id uuid not null references usuarios on delete cascade,
  enviado_em timestamptz not null default now(),
  unique (onda_id, usuario_id)
);
create index on alertas_destinatarios (usuario_id, enviado_em);

create table envios_push (
  id uuid primary key default gen_random_uuid(),
  destinatario_id uuid not null references alertas_destinatarios on delete cascade,
  dispositivo_id uuid not null references dispositivos on delete cascade,
  expo_ticket_id text,
  status text not null,
  enviado_em timestamptz not null default now()
);
create index on envios_push (destinatario_id);
create index on envios_push (dispositivo_id);

create table envios_email (
  id uuid primary key default gen_random_uuid(),
  destinatario_id uuid not null references alertas_destinatarios on delete cascade,
  resend_email_id text,
  status text not null,
  enviado_em timestamptz not null default now()
);
create index on envios_email (destinatario_id);

-- Registros e tarefa agendada
create table registros_login (
  id uuid primary key default gen_random_uuid(),
  usuario_id uuid not null references usuarios on delete cascade,
  dispositivo_id uuid references dispositivos on delete set null,
  ocorrido_em timestamptz not null default now()
);
create index on registros_login (usuario_id);
create index on registros_login (dispositivo_id);
create index on registros_login (ocorrido_em);

create table registros_acesso (
  id uuid primary key default gen_random_uuid(),
  usuario_id uuid not null references usuarios on delete cascade,
  ocorrido_em timestamptz not null default now()
);
create index on registros_acesso (usuario_id);
create index on registros_acesso (ocorrido_em);

create table execucoes_tarefa (
  id uuid primary key default gen_random_uuid(),
  iniciada_em timestamptz not null default now(),
  finalizada_em timestamptz,
  raios_expandidos integer not null default 0,
  ondas_criadas integer not null default 0,
  desaparecimentos_expirados integer not null default 0,
  erro text
);
create index on execucoes_tarefa (iniciada_em);

-- Só a API acessa os dados: RLS ligado, sem políticas, e nenhum privilégio para as chaves públicas.
do $$
declare t text;
begin
  foreach t in array array['usuarios', 'consentimentos_lgpd', 'enderecos_usuario', 'dispositivos', 'pets',
    'pet_fotos', 'desaparecimentos', 'avistamentos', 'ondas_alerta', 'alertas_destinatarios', 'envios_push',
    'envios_email', 'registros_login', 'registros_acesso', 'execucoes_tarefa']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

insert into storage.buckets (id, name, public) values ('fotos-pets', 'fotos-pets', false);

-- A cada 5 min o banco chama a API. Enquanto os segredos api_url e jobs_segredo não existirem no Vault, não faz nada.
select cron.schedule('expandir-raios', '*/5 * * * *', $$
  select net.http_post(
    url := u.decrypted_secret || '/jobs/expandir-raios',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-jobs-segredo', s.decrypted_secret),
    timeout_milliseconds := 60000
  )
  from vault.decrypted_secrets u, vault.decrypted_secrets s
  where u.name = 'api_url' and s.name = 'jobs_segredo'
$$);
