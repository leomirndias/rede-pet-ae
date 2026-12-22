import { sql, type Transaction } from 'kysely'
import { type Banco, comoPonto, db } from './db.ts'
import { type Email, enviarEmails, enviarPushes, escaparHtml } from './envios.ts'
import { assinarFotos } from './fotos.ts'

const SETE_DIAS = 7 * 24 * 3600

/** Grava a onda e seus destinatários. Devolve null se a onda já existia. O envio vem depois do commit (enviarOnda). */
export async function criarOnda(trx: Transaction<Banco>, desaparecimentoId: string, numero: number, raioM: number) {
  // Uma onda por vez: duas simultâneas contariam o limite diário sem enxergar uma à outra.
  await sql`select pg_advisory_xact_lock(hashtext('ondas_alerta'))`.execute(trx)
  const onda = await trx
    .insertInto('ondas_alerta')
    .values({ desaparecimento_id: desaparecimentoId, numero, raio_m: raioM })
    .onConflict((c) => c.doNothing())
    .returning('id')
    .executeTakeFirst()
  if (!onda) return null
  await sql`
    insert into alertas_destinatarios (onda_id, usuario_id)
    select ${onda.id}, e.usuario_id
    from desaparecimentos d
    join enderecos_usuario e on st_dwithin(e.localizacao, d.local_real, ${raioM})
    where d.id = ${desaparecimentoId}
      and e.usuario_id <> d.tutor_id
      and not exists ( -- TTL: já alertado sobre este desaparecimento nas últimas 24 h
        select 1 from alertas_destinatarios ad
        join ondas_alerta o on o.id = ad.onda_id
        where ad.usuario_id = e.usuario_id and o.desaparecimento_id = d.id
          and ad.enviado_em > now() - interval '24 hours')
      and (select count(*) from alertas_destinatarios ad -- limite diário por usuário
           where ad.usuario_id = e.usuario_id
             and ad.enviado_em > now() - interval '24 hours') < 3
  `.execute(trx)
  return onda.id
}

const dadosDoPet = (desaparecimentoId: string) =>
  db
    .selectFrom('desaparecimentos as d')
    .innerJoin('pets as p', 'p.id', 'd.pet_id')
    .select(['d.id', 'd.tutor_id', 'd.raio_atual_m', 'p.nome', 'p.especie', 'p.cor', 'p.porte'])
    .select(comoPonto('d.centro_publico').as('centro'))
    .select((eb) =>
      eb.selectFrom('pet_fotos').select('caminho_storage').whereRef('pet_id', '=', 'p.id').orderBy('ordem').limit(1).as('foto'),
    )
    .where('d.id', '=', desaparecimentoId)
    .executeTakeFirstOrThrow()

const emailDe = sql<string>`(select a.email from auth.users a where a.id = u.id)`

// shortcut: se a API cair entre o commit da onda e o envio, a onda não é reenviada (preferimos perder a duplicar); criar fila se o volume crescer.
/** Envia push e e-mail da onda e registra cada envio. Falha de provedor fica registrada, não derruba quem chamou. */
export async function enviarOnda(ondaId: string) {
  try {
    const onda = await db.selectFrom('ondas_alerta').selectAll().where('id', '=', ondaId).executeTakeFirstOrThrow()
    const pet = await dadosDoPet(onda.desaparecimento_id)
    const [aparelhos, porEmail] = await Promise.all([
      db
        .selectFrom('alertas_destinatarios as ad')
        .innerJoin('dispositivos as d', 'd.usuario_id', 'ad.usuario_id')
        .select(['ad.id as destinatario_id', 'd.id as dispositivo_id', 'd.expo_push_token'])
        .where('ad.onda_id', '=', ondaId)
        .where('d.ativo', '=', true)
        .execute(),
      db
        .selectFrom('alertas_destinatarios as ad')
        .innerJoin('usuarios as u', 'u.id', 'ad.usuario_id')
        .select(['ad.id as destinatario_id', 'u.id as usuario_id', emailDe.as('email')])
        .where('ad.onda_id', '=', ondaId)
        .where('u.alerta_email', '=', true)
        .execute(),
    ])

    const titulo = `${pet.nome} desapareceu perto de você`
    const push = async () => {
      const envios = await enviarPushes(
        aparelhos.map((a) => ({
          token: a.expo_push_token,
          titulo,
          texto: `${pet.especie}, porte ${pet.porte}, cor ${pet.cor}. Toque para ver a foto e a região.`,
          desaparecimentoId: pet.id,
        })),
      )
      if (!envios.length) return
      await db
        .insertInto('envios_push')
        .values(
          aparelhos.map((a, i) => ({
            destinatario_id: a.destinatario_id,
            dispositivo_id: a.dispositivo_id,
            expo_ticket_id: envios[i]!.id,
            status: envios[i]!.status,
          })),
        )
        .execute()
    }
    const email = async () => {
      if (!porEmail.length) return
      const foto = pet.foto ? (await assinarFotos([pet.foto], SETE_DIAS)).get(pet.foto) : undefined
      const mapa = `https://www.openstreetmap.org/#map=15/${pet.centro.lat}/${pet.centro.lng}`
      const html = `<h1 style="font-size:22px">${escaparHtml(titulo)}</h1>
        ${foto ? `<img src="${escaparHtml(foto)}" alt="Foto de ${escaparHtml(pet.nome)}" width="320" style="max-width:100%;border-radius:8px">` : ''}
        <p>${escaparHtml(`${pet.especie}, porte ${pet.porte}, cor ${pet.cor}.`)}</p>
        <p>A busca cobre cerca de ${(onda.raio_m / 1000).toLocaleString('pt-BR')} km em volta <a href="${mapa}">desta região</a>.
        Se você vir o animal, abra o app Rede Pet e toque em “Vi este animal”.</p>`
      const envios = await enviarEmails(
        porEmail.map((u): Email => ({ usuarioId: u.usuario_id, para: u.email, assunto: titulo, html })),
      )
      await db
        .insertInto('envios_email')
        .values(
          porEmail.map((u, i) => ({
            destinatario_id: u.destinatario_id,
            resend_email_id: envios[i]!.id,
            status: envios[i]!.status,
          })),
        )
        .execute()
    }
    // Um canal com problema não pode impedir o outro.
    for (const r of await Promise.allSettled([push(), email()])) if (r.status === 'rejected') throw r.reason
  } catch (e) {
    console.error('envio da onda', ondaId, e)
  }
}

export async function avisarTutor(avistamentoId: string, desaparecimentoId: string) {
  try {
    const pet = await dadosDoPet(desaparecimentoId)
    const titulo = `Alguém viu ${pet.nome}!`
    const [aparelhos, tutor] = await Promise.all([
      db.selectFrom('dispositivos').select('expo_push_token').where('usuario_id', '=', pet.tutor_id).where('ativo', '=', true).execute(),
      db.selectFrom('usuarios as u').select(['u.id', 'u.alerta_email', emailDe.as('email')]).where('u.id', '=', pet.tutor_id).executeTakeFirstOrThrow(),
    ])
    const [pushes, emails] = await Promise.all([
      enviarPushes(
        aparelhos.map((a) => ({
          token: a.expo_push_token,
          titulo,
          texto: 'Toque para ver o local exato do avistamento.',
          desaparecimentoId,
        })),
      ),
      tutor.alerta_email
        ? enviarEmails([
            {
              usuarioId: tutor.id,
              para: tutor.email,
              assunto: titulo,
              html: `<h1 style="font-size:22px">${escaparHtml(titulo)}</h1><p>Abra o app Rede Pet, em “Meus desaparecimentos”, para ver o local exato e a observação.</p>`,
            },
          ])
        : [],
    ])
    const agora = new Date()
    await db
      .updateTable('avistamentos')
      .set({
        tutor_avisado_push_em: pushes.some((p) => p.status === 'ok') ? agora : null,
        tutor_avisado_email_em: emails.some((e) => e.status === 'ok') ? agora : null,
      })
      .where('id', '=', avistamentoId)
      .execute()
  } catch (e) {
    console.error('aviso ao tutor', avistamentoId, e)
  }
}

/** Idempotente: cada desaparecimento só avança se ainda estiver vencido quando a linha é travada. */
export async function expandirRaios() {
  const execucao = await db.insertInto('execucoes_tarefa').defaultValues().returning('id').executeTakeFirstOrThrow()
  const erros: string[] = []
  let expandidos = 0
  let ondas = 0
  let expirados = 0
  try {
    const r = await db
      .updateTable('desaparecimentos')
      .set({ status: 'expirado', encerrado_em: sql`now()`, proxima_expansao_em: null })
      .where('status', '=', 'ativo')
      .where('expira_em', '<=', sql<Date>`now()`)
      .executeTakeFirst()
    expirados = Number(r.numUpdatedRows)

    const vencidos = await db
      .selectFrom('desaparecimentos')
      .select('id')
      .where('status', '=', 'ativo')
      .where('proxima_expansao_em', '<=', sql<Date>`now()`)
      .orderBy('proxima_expansao_em')
      .execute()

    for (const { id } of vencidos) {
      try {
        const ondaId = await db.transaction().execute(async (trx) => {
          const d = await trx
            .selectFrom('desaparecimentos')
            .select(['raio_atual_m', 'raio_max_m', 'passo_m'])
            .where('id', '=', id)
            .where('status', '=', 'ativo')
            .where('proxima_expansao_em', '<=', sql<Date>`now()`)
            .forUpdate()
            .skipLocked()
            .executeTakeFirst()
          if (!d) return null
          const raio = Math.min(d.raio_atual_m + d.passo_m, d.raio_max_m)
          await trx
            .updateTable('desaparecimentos')
            .set({
              raio_atual_m: raio,
              // No raio máximo não há mais o que expandir: esta é a última onda.
              proxima_expansao_em: raio < d.raio_max_m ? sql<Date>`now() + make_interval(mins => intervalo_expansao_min)` : null,
            })
            .where('id', '=', id)
            .execute()
          const { ultima } = await trx
            .selectFrom('ondas_alerta')
            .select((eb) => eb.fn.coalesce(eb.fn.max('numero'), sql<number>`0`).as('ultima'))
            .where('desaparecimento_id', '=', id)
            .executeTakeFirstOrThrow()
          return criarOnda(trx, id, ultima + 1, raio)
        })
        if (!ondaId) continue
        expandidos++
        ondas++
        await enviarOnda(ondaId)
      } catch (e) {
        console.error('expansão', id, e)
        erros.push(`${id}: ${e instanceof Error ? e.message : e}`)
      }
    }
  } catch (e) {
    console.error('expandir raios', e)
    erros.push(e instanceof Error ? e.message : String(e))
  }
  const resultado = { raios_expandidos: expandidos, ondas_criadas: ondas, desaparecimentos_expirados: expirados, erro: erros.join('\n') || null }
  await db.updateTable('execucoes_tarefa').set({ ...resultado, finalizada_em: sql`now()` }).where('id', '=', execucao.id).execute()
  return resultado
}
