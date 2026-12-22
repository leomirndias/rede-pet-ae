# Rede Pet: API

API em Express + TypeScript do MVP acadêmico. O Node 24 executa o TypeScript direto, sem etapa de build.

## Testar na sua máquina

Precisa de Node 24, Docker aberto e a [CLI do Supabase](https://supabase.com/docs/guides/local-development).

1. `npm install`
2. `npm run db:start` sobe Postgres + PostGIS, Auth e Storage nas portas 563xx e aplica as migrações
3. `npm test` roda o roteiro de aceite do plano (Nominatim, ViaCEP, Expo e Resend são simulados)

Se a conexão cair logo depois de `npm run db:reset`, rode `docker restart supabase_db_api-rede-pet`.

## Ligar ao Supabase na nuvem

1. `supabase link --project-ref <ref>` e `supabase db push`
2. Em Authentication, desligue "Allow new users to sign up" e mantenha o provedor de e-mail ligado. Só a API cria contas.
3. Copie `.env.example` para `.env` e preencha.
4. `npm run dev`

### Busca de endereço (Nominatim)

A API usa o servidor público do OpenStreetMap, sem chave. Leia a [política de uso](https://operations.osmfoundation.org/policies/nominatim/) antes de publicar. O que ela exige e já está no código: no máximo 1 consulta por segundo somando todos os usuários, `User-Agent` que identifica o app, cache e crédito ao OpenStreetMap. Também é proibido usar o serviço para autocompletar ou consultar em massa.

O limite vale para **uma** instância da API. Para trocar de servidor, mude `NOMINATIM_URL`; não é preciso novo build do app.

### Tarefa agendada

O `pg_cron` chama `POST /jobs/expandir-raios` a cada 5 minutos, mas só depois que os dois segredos existirem. No SQL Editor:

```sql
select vault.create_secret('https://sua-api.exemplo.com', 'api_url');
select vault.create_secret('mesmo valor de JOBS_SEGREDO', 'jobs_segredo');
```

### Administrador

```sql
update usuarios set papel = 'admin'
where id = (select id from auth.users where email = 'voce@exemplo.com');
```

## Sessão piloto

Com `MODO_DEMONSTRACAO=true`, a tela de publicar mostra a chave que expande o raio a cada 10 minutos. Desligue depois.
