import { setTimeout } from 'node:timers/promises'
import { z } from 'zod'
import type { Ponto } from './db.ts'
import { env } from './env.ts'
import { ErroHttp } from './erros.ts'

async function buscarJson(url: URL | string, servico: string, headers?: Record<string, string>): Promise<unknown> {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return await r.json()
  } catch (e) {
    console.error(servico, e)
    throw new ErroHttp(502, `O serviço de ${servico} não respondeu. Tente de novo em instantes.`)
  }
}

const respostaViaCep = z.object({ logradouro: z.string(), bairro: z.string(), localidade: z.string(), uf: z.string() })

export async function consultarCep(cep: string) {
  const dados = respostaViaCep.safeParse(await buscarJson(`https://viacep.com.br/ws/${cep}/json/`, 'CEP'))
  if (!dados.success) throw new ErroHttp(404, 'CEP não encontrado.')
  const { logradouro, bairro, localidade, uf } = dados.data
  return { cep, logradouro, bairro, cidade: localidade, uf }
}

const respostaNominatim = z.array(
  z.object({
    lat: z.coerce.number(),
    lon: z.coerce.number(),
    address: z.object({ house_number: z.string(), postcode: z.string() }).partial(),
  }),
)
type Resultados = z.infer<typeof respostaNominatim>

// A política do Nominatim público pede no máximo 1 consulta por segundo, somando todos os usuários, e cache.
// shortcut: fila e cache na memória, só valem com uma instância da API; com mais de uma, levar os dois para o banco.
const INTERVALO_MS = 1100
const CACHE_MAX = 500
const cache = new Map<string, Resultados>()
let proximaVaga = 0

async function nominatim(filtros: Record<string, string>): Promise<Resultados> {
  const url = new URL('/search', env.NOMINATIM_URL)
  url.search = new URLSearchParams({ ...filtros, country: 'Brasil', format: 'jsonv2', addressdetails: '1', 'accept-language': 'pt-BR' }).toString()
  const guardado = cache.get(url.href)
  if (guardado) return guardado

  const espera = Math.max(0, proximaVaga - Date.now())
  if (espera > 10_000) throw new ErroHttp(503, 'Muita gente está buscando endereços agora. Tente de novo em instantes.')
  proximaVaga = Date.now() + espera + INTERVALO_MS
  await setTimeout(espera)

  const resultados = respostaNominatim.parse(await buscarJson(url, 'endereço', { 'user-agent': env.NOMINATIM_USER_AGENT }))
  if (cache.size >= CACHE_MAX) cache.clear()
  cache.set(url.href, resultados)
  return resultados
}

type Endereco = { cep: string; logradouro: string; numero: string; cidade: string; uf: string }
export type Precisao = 'numero' | 'rua' | 'cidade'

/** Ponto de partida para a pessoa conferir no mapa. Nome, complemento e bairro não saem da API. */
export async function geocodificar(e: Endereco): Promise<{ ponto: Ponto; precisao: Precisao }> {
  const local = { city: e.cidade, state: e.uf }
  const ruas = await nominatim({ street: `${e.numero} ${e.logradouro}`, ...local })
  const casa = ruas.find((r) => r.address.house_number === e.numero)
  // Uma avenida longa volta em vários trechos: o CEP indica o mais próximo.
  const rua = casa ?? ruas.find((r) => r.address.postcode?.replace(/\D/g, '') === e.cep) ?? ruas[0]
  const achado = rua ?? (await nominatim(local))[0]
  if (!achado) throw new ErroHttp(422, 'Não encontramos esta cidade no mapa. Confira os dados.')
  return { ponto: { lat: achado.lat, lng: achado.lon }, precisao: casa ? 'numero' : rua ? 'rua' : 'cidade' }
}
