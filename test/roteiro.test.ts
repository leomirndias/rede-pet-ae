// Teste de aceite do plano, contra o Supabase local. Só os serviços externos são simulados.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { gunzipSync, zstdDecompressSync } from 'node:zlib'
import { sql } from 'kysely'
import sharp from 'sharp'

const PONTO_REAL = { lat: -18.4192, lng: -49.2158 } // centro de Itumbiara
// 1 grau de latitude ≈ 111 km: ponto a tantos metros ao norte do ponto real.
const aMetros = (m: number) => ({ lat: PONTO_REAL.lat + m / 110_700, lng: PONTO_REAL.lng })

const pushes: { to: string; title: string; body: string }[] = []
const emails: { to: string; subject: string; html: string }[] = []
const tokensMortos = new Set<string>()
const buscas: { em: number; agente: string | null; url: URL }[] = []

const fetchReal = globalThis.fetch
globalThis.fetch = async (entrada, init) => {
  const url = new URL(entrada instanceof Request ? entrada.url : entrada)
  const corpo = async () => {
    // O SDK da Expo comprime lotes grandes.
    const dados = Buffer.from(await new Response(init?.body as BodyInit).arrayBuffer())
    const codificacao = new Headers(init?.headers).get('content-encoding')
    return JSON.parse((codificacao === 'zstd' ? zstdDecompressSync(dados) : codificacao === 'gzip' ? gunzipSync(dados) : dados).toString())
  }
  if (url.host === 'nominatim.teste') {
    buscas.push({ em: Date.now(), agente: new Headers(init?.headers).get('user-agent'), url })
    const rua = url.searchParams.get('street')
    const trecho = (lat: string, postcode: string, house_number?: string) => ({ lat, lon: '-49.2', address: { postcode, house_number } })
    if (!rua) return Response.json(url.searchParams.get('city') === 'Itumbiara' ? [trecho('-18.41', '')] : [])
    if (rua.includes('Rua Nova')) return Response.json([])
    return Response.json([trecho('-18.1', '75500-001'), trecho('-18.2', '75503-000'), ...(rua === '10 Rua A' ? [trecho('-18.3', '75500-001', '10')] : [])])
  }
  if (url.host === 'viacep.com.br') {
    if (url.pathname.includes('99999999')) return Response.json({ erro: 'true' })
    return Response.json({ logradouro: 'Rua A', bairro: 'Centro', localidade: 'Itumbiara', uf: 'GO' })
  }
  if (url.host === 'exp.host') {
    const lote = await corpo()
    pushes.push(...lote)
    return Response.json({
      data: lote.map((m: { to: string }) =>
        tokensMortos.has(m.to)
          ? { status: 'error', message: 'x', details: { error: 'DeviceNotRegistered' } }
          : { status: 'ok', id: randomUUID() },
      ),
    })
  }
  if (url.host === 'api.resend.com') {
    const lote = await corpo()
    emails.push(...lote)
    return Response.json({ data: lote.map(() => ({ id: randomUUID() })) })
  }
  return fetchReal(entrada, init)
}

const { app } = await import('../src/app.ts')
const { db } = await import('../src/db.ts')

let base = ''
let servidor: ReturnType<typeof app.listen>

type Opcoes = { token?: string; json?: unknown; form?: FormData; headers?: Record<string, string> }
async function chamar(metodo: string, rota: string, { token, json, form, headers }: Opcoes = {}) {
  const r = await fetchReal(base + rota, {
    method: metodo,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(json !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: form ?? (json === undefined ? undefined : JSON.stringify(json)),
  })
  const texto = await r.text()
  return { status: r.status, texto, corpo: r.headers.get('content-type')?.includes('json') ? JSON.parse(texto) : null }
}

async function novaPessoa(nome: string, metros: number, alertaEmail = false) {
  const email = `${nome}-${randomUUID()}@example.com`.toLowerCase()
  const cadastro = await chamar('POST', '/auth/cadastro', { json: { nome, email, senha: 'senha-de-teste' } })
  assert.equal(cadastro.status, 201, cadastro.texto)
  const token: string = cadastro.corpo.access_token
  const push = `ExponentPushToken[${randomUUID()}]`
  const endereco = { cep: '75503000', logradouro: 'Rua A', numero: String(metros), bairro: 'Centro', cidade: 'Itumbiara', uf: 'GO', ponto: aMetros(metros) }
  assert.equal((await chamar('PUT', '/me/endereco', { token, json: endereco })).status, 403, 'endereço só depois do aceite')
  assert.equal((await chamar('POST', '/me/consentimento', { token, json: { versao_termo: '1.0' } })).status, 204)
  assert.equal((await chamar('PUT', '/me/endereco', { token, json: endereco })).status, 204)
  assert.equal((await chamar('PUT', '/me/dispositivo', { token, json: { expo_push_token: push } })).status, 204)
  if (alertaEmail) assert.equal((await chamar('PATCH', '/me', { token, json: { alerta_email: true } })).status, 200)
  const { corpo } = await chamar('GET', '/me', { token })
  return { id: corpo.id as string, email, token, push }
}

async function publicar(token: string, extra: Record<string, string> = {}) {
  const foto = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#a52' } })
    .jpeg()
    .withExif({ IFD0: { Make: 'CAMERA' }, IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '18/1 25/1 0/1' } })
    .toBuffer()
  assert.ok((await sharp(foto).metadata()).exif, 'a foto de entrada precisa ter EXIF para o teste valer')
  const form = new FormData()
  const campos = { nome: 'Rex <b>', especie: 'cachorro', porte: 'medio', cor: 'caramelo', descricao: 'Coleira azul', lat: String(PONTO_REAL.lat), lng: String(PONTO_REAL.lng), ...extra }
  for (const [k, v] of Object.entries(campos)) form.set(k, v)
  form.append('fotos', new Blob([new Uint8Array(foto)], { type: 'image/jpeg' }), 'rex.jpg')
  return chamar('POST', '/desaparecimentos', { token, form })
}

const job = (segredo = process.env.JOBS_SEGREDO!) => chamar('POST', '/jobs/expandir-raios', { headers: { 'x-jobs-segredo': segredo } })
const vencer = (id: string) =>
  db.updateTable('desaparecimentos').set({ proxima_expansao_em: sql<Date>`now() - interval '1 second'` }).where('id', '=', id).execute()
const recebidos = (push: string) => pushes.filter((p) => p.to === push).length

before(async () => {
  // Banco local descartável: apaga as pessoas de execuções anteriores.
  await sql`delete from auth.users where email like '%@example.com'`.execute(db)
  servidor = app.listen(0)
  await new Promise((ok) => servidor.once('listening', ok))
  base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`
})
after(async () => {
  servidor.close()
  await db.destroy()
})

test('roteiro de aceite: publicar, alertar, expandir, avistar, encontrar', async () => {
  const a = await novaPessoa('Ana', 5, true)
  const b = await novaPessoa('Bia', 700, true)
  const c = await novaPessoa('Caio', 1300)
  const longe = await novaPessoa('Lia', 9000)

  const pub = await publicar(a.token, { intervalo_expansao_min: '10' })
  assert.equal(pub.status, 201, pub.texto)
  const id: string = pub.corpo.id

  assert.deepEqual([a, b, c, longe].map((p) => recebidos(p.push)), [0, 1, 0, 0], 'onda 1 só alcança quem está a 1 km')
  assert.deepEqual(emails.map((e) => e.to), [b.email])
  assert.ok(!emails[0]!.html.includes('<b>'), 'nome do pet escapado no e-mail')

  // Privacidade: o ponto real não aparece, e o círculo fica deslocado até 40% do raio.
  const lista = await chamar('GET', `/desaparecimentos?lat=${PONTO_REAL.lat}&lng=${PONTO_REAL.lng}`, { token: b.token })
  const item = lista.corpo.find((d: { id: string }) => d.id === id)
  assert.ok(item && item.distancia_m <= 401, lista.texto)
  assert.notDeepEqual(item.centro, PONTO_REAL)
  assert.ok(!lista.texto.includes('local_real') && !lista.texto.includes('tutor_id'))
  const detalheB = await chamar('GET', `/desaparecimentos/${id}`, { token: b.token })
  assert.deepEqual(detalheB.corpo.centro, item.centro, 'o centro não muda entre consultas')
  assert.equal(detalheB.corpo.avistamentos, undefined)

  const foto = Buffer.from(await (await fetchReal(item.fotos[0])).arrayBuffer())
  const meta = await sharp(foto).metadata()
  assert.equal(meta.exif, undefined, 'foto publicada sem metadados')
  assert.equal(meta.width, 1280)

  // Expansão: nada vence antes da hora; ao vencer, C entra e B fica de fora pelo TTL.
  assert.equal((await job('errado')).status, 401)
  await job()
  assert.equal(recebidos(c.push), 0)
  await vencer(id)
  await Promise.all([job(), job()]) // duas execuções ao mesmo tempo não duplicam
  assert.deepEqual([b, c, longe].map((p) => recebidos(p.push)), [1, 1, 0])
  const { corpo: depois } = await chamar('GET', `/desaparecimentos/${id}`, { token: b.token })
  assert.equal(depois.raio_atual_m, 1500)

  // Avistamento
  const local = { lat: -18.42, lng: -49.22 }
  const visto = await chamar('POST', `/desaparecimentos/${id}/avistamentos`, { token: b.token, json: { ...local, observacao: 'Na praça' } })
  assert.equal(visto.status, 201, visto.texto)
  assert.equal(recebidos(a.push), 1)
  assert.equal(emails.at(-1)!.to, a.email)
  const { corpo: doTutor } = await chamar('GET', `/desaparecimentos/${id}`, { token: a.token })
  assert.deepEqual(doTutor.avistamentos.map((v: { ponto: unknown; observacao: string }) => [v.ponto, v.observacao]), [[local, 'Na praça']])

  // Encerramento
  assert.equal((await chamar('PATCH', `/desaparecimentos/${id}/encontrado`, { token: b.token })).status, 404, 'só o tutor encerra')
  assert.equal((await chamar('PATCH', `/desaparecimentos/${id}/encontrado`, { token: a.token })).status, 204)
  const antes = pushes.length
  await job()
  assert.equal(pushes.length, antes)
  assert.equal((await chamar('POST', `/desaparecimentos/${id}/avistamentos`, { token: b.token, json: local })).status, 404)
  const { corpo: historico } = await chamar('GET', '/me/desaparecimentos', { token: a.token })
  assert.deepEqual(historico.map((h: { status: string; avistamentos: number }) => [h.status, h.avistamentos]), [['encontrado', 1]])

  // Administração
  assert.equal((await chamar('GET', '/admin/acessos', { token: a.token })).status, 403)
  await db.updateTable('usuarios').set({ papel: 'admin' }).where('id', '=', a.id).execute()
  await chamar('POST', '/me/acesso', { token: b.token })
  const acessos = await chamar('GET', '/admin/acessos', { token: a.token })
  assert.ok(acessos.corpo.total_logins >= 4 && acessos.corpo.acessos.some((r: { nome: string }) => r.nome === 'Bia'))
  const execucoes = await chamar('GET', '/admin/execucoes', { token: a.token })
  assert.ok(execucoes.corpo.some((e: { ondas_criadas: number; finalizada_em: string }) => e.ondas_criadas === 1 && e.finalizada_em))
})

test('limite de 3 alertas por dia, aparelho morto e link de descadastro', async () => {
  const tutor = await novaPessoa('Tito', 5)
  const vizinho = await novaPessoa('Vera', 300, true)
  const semApp = await novaPessoa('Saulo', 300)
  tokensMortos.add(semApp.push)
  for (let i = 0; i < 4; i++) assert.equal((await publicar(tutor.token)).status, 201)
  assert.equal(recebidos(vizinho.push), 3)
  assert.equal(recebidos(semApp.push), 1, 'aparelho sem registro é desativado no primeiro erro')

  const link = new URL(emails.findLast((e) => e.to === vizinho.email)!.html.match(/href="(http:\/\/api\.teste[^"]+)"/)![1]!)
  assert.equal((await chamar('GET', link.pathname + link.search)).status, 200)
  assert.equal((await chamar('GET', '/me', { token: vizinho.token })).corpo.alerta_email, true, 'abrir o link não desativa sozinho')
  assert.equal((await chamar('POST', `/email/desativar?u=${tutor.id}&t=${link.searchParams.get('t')}`)).status, 400)
  assert.equal((await chamar('POST', link.pathname + link.search)).status, 200)
  assert.equal((await chamar('GET', '/me', { token: vizinho.token })).corpo.alerta_email, false)
})

test('raio para em 5 km, caso antigo expira e moderação remove', async () => {
  const tutor = await novaPessoa('Rita', 5)
  const outro = await novaPessoa('Otto', 9000)
  const { corpo } = await publicar(tutor.token)
  for (let i = 0; i < 9; i++) { // 8 expansões levam de 1 a 5 km; a nona não pode passar disso
    await vencer(corpo.id)
    await job()
  }
  const linha = () => db.selectFrom('desaparecimentos').selectAll().where('id', '=', corpo.id).executeTakeFirstOrThrow()
  assert.equal((await linha()).raio_atual_m, 5000)

  await db.updateTable('desaparecimentos').set({ expira_em: sql<Date>`now()` }).where('id', '=', corpo.id).execute()
  await job()
  assert.deepEqual([(await linha()).status, (await linha()).proxima_expansao_em], ['expirado', null])

  await db.updateTable('usuarios').set({ papel: 'admin' }).where('id', '=', outro.id).execute()
  assert.equal((await chamar('DELETE', `/admin/desaparecimentos/${corpo.id}`, { token: tutor.token })).status, 403)
  assert.equal((await chamar('DELETE', `/admin/desaparecimentos/${corpo.id}`, { token: outro.token })).status, 204)
  assert.equal((await linha()).removido_por, outro.id)
  assert.equal((await chamar('PATCH', `/desaparecimentos/${corpo.id}/encontrado`, { token: tutor.token })).status, 404)
})

test('conta: erros claros, sessão e exclusão completa', async () => {
  assert.equal((await chamar('GET', '/me')).status, 401)
  assert.equal((await chamar('GET', '/me', { token: 'lixo' })).status, 401)
  const p = await novaPessoa('Dani', 5)
  assert.equal((await chamar('POST', '/auth/cadastro', { json: { nome: 'Dani', email: p.email, senha: 'outra-senha' } })).status, 409)
  assert.equal((await chamar('POST', '/auth/login', { json: { email: p.email, senha: 'errada' } })).status, 401)
  const { corpo: s } = await chamar('POST', '/auth/login', { json: { email: p.email, senha: 'senha-de-teste', expo_push_token: p.push } })
  const nova = await chamar('POST', '/auth/renovar', { json: { refresh_token: s.refresh_token } })
  assert.equal(nova.status, 200, nova.texto)
  assert.equal((await chamar('POST', '/auth/renovar', { json: { refresh_token: 'lixo' } })).status, 401)
  assert.equal((await chamar('GET', '/cep/75503000', { token: p.token })).corpo.cidade, 'Itumbiara')
  assert.equal((await chamar('GET', '/cep/99999999', { token: p.token })).status, 404)

  assert.equal((await publicar(p.token, { lat: '' })).status, 400)
  const semFoto = new FormData()
  for (const [k, v] of Object.entries({ nome: 'X', especie: 'gato', porte: 'medio', cor: 'x', descricao: 'x', lat: '1', lng: '1' })) semFoto.set(k, v)
  assert.equal((await chamar('POST', '/desaparecimentos', { token: p.token, form: semFoto })).status, 400)
  const falsa = new FormData()
  for (const [k, v] of semFoto) falsa.set(k, v)
  falsa.append('fotos', new Blob(['não sou imagem'], { type: 'image/jpeg' }), 'x.jpg')
  assert.equal((await chamar('POST', '/desaparecimentos', { token: p.token, form: falsa })).status, 400)

  assert.equal((await publicar(p.token)).status, 201)
  const caminhos = await db.selectFrom('pet_fotos as f').innerJoin('pets as t', 't.id', 'f.pet_id').select('f.caminho_storage').where('t.tutor_id', '=', p.id).execute()
  assert.equal((await chamar('POST', '/auth/sair', { token: s.access_token, json: { expo_push_token: p.push } })).status, 204)
  assert.equal((await db.selectFrom('dispositivos').select('ativo').where('expo_push_token', '=', p.push).executeTakeFirstOrThrow()).ativo, false)
  assert.equal((await chamar('DELETE', '/me', { token: p.token })).status, 204)
  assert.equal((await chamar('GET', '/me', { token: p.token })).status, 401, 'token antigo não vale depois da exclusão')
  const sobras = await sql<{ n: number }>`
    select (select count(*) from desaparecimentos where tutor_id = ${p.id})::int
         + (select count(*) from auth.users where id = ${p.id})::int
         + (select count(*) from storage.objects where name = ${caminhos[0]!.caminho_storage})::int as n`.execute(db)
  assert.equal(sobras.rows[0]!.n, 0)
})

test('chave pública não lê nenhuma tabela', async () => {
  const { rows } = await sql<{ t: string }>`
    select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and (not c.relrowsecurity or has_table_privilege('anon', c.oid, 'select') or has_table_privilege('authenticated', c.oid, 'select'))`.execute(db)
  assert.deepEqual(rows, [])
})

test('endereço: sugere o ponto, diz a precisão e só grava o que a pessoa confirma', async () => {
  const { token } = await novaPessoa('Nina', 100)
  const antes = (await chamar('GET', '/me', { token })).corpo.endereco.ponto
  const base = { cep: '75503000', logradouro: 'Rua A', numero: '10', complemento: 'Apto 99', bairro: 'Centro', cidade: 'Itumbiara', uf: 'GO' }
  const localizar = (extra = {}) => chamar('POST', '/me/endereco/localizar', { token, json: { ...base, ...extra } })

  // Ao mesmo tempo, para provar que a fila respeita 1 consulta por segundo.
  const [casa, rua, cidade, nada] = await Promise.all([
    localizar(),
    localizar({ numero: '11' }),
    localizar({ logradouro: 'Rua Nova' }),
    localizar({ logradouro: 'Rua Nova', cidade: 'Lugar Nenhum' }),
  ])
  assert.deepEqual(casa.corpo, { ponto: { lat: -18.3, lng: -49.2 }, precisao: 'numero' })
  assert.deepEqual(rua.corpo, { ponto: { lat: -18.2, lng: -49.2 }, precisao: 'rua' }, 'trecho do mesmo CEP')
  assert.deepEqual(cidade.corpo, { ponto: { lat: -18.41, lng: -49.2 }, precisao: 'cidade' })
  assert.equal(nada.status, 422)
  const tempos = buscas.map((b) => b.em).sort((x, y) => x - y)
  assert.equal(tempos.length, 6)
  for (let i = 1; i < tempos.length; i++) assert.ok(tempos[i]! - tempos[i - 1]! >= 1000, 'uma consulta por segundo')
  assert.ok(buscas.every((b) => b.agente?.startsWith('RedePet/')), 'a política exige identificar o app')
  assert.ok(buscas.every((b) => !/Apto|Centro/.test(decodeURIComponent(b.url.search))), 'complemento e bairro não saem da API')

  await localizar()
  assert.equal(buscas.length, 6, 'a repetição vem do cache')

  assert.deepEqual((await chamar('GET', '/me', { token })).corpo.endereco.ponto, antes, 'localizar não grava')
  assert.equal((await chamar('PUT', '/me/endereco', { token, json: base })).status, 400, 'sem ponto não grava')
  const ponto = { lat: -18.42, lng: -49.21 }
  assert.equal((await chamar('PUT', '/me/endereco', { token, json: { ...base, ponto } })).status, 204)
  assert.deepEqual((await chamar('GET', '/me', { token })).corpo.endereco.ponto, ponto)
})
