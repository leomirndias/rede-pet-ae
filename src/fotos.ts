import multer from 'multer'
import sharp from 'sharp'
import { ErroHttp } from './erros.ts'
import { supabase } from './supabase.ts'

const bucket = () => supabase.storage.from('fotos-pets')

export const receberFotos = multer({
  storage: multer.memoryStorage(),
  limits: { files: 3, fileSize: 10 * 1024 * 1024 },
}).array('fotos', 3)

/** Regrava a imagem: aplica a rotação e descarta todos os metadados, inclusive o GPS. */
export async function limparFoto(original: Buffer): Promise<Buffer> {
  try {
    return await sharp(original)
      .rotate()
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer()
  } catch {
    throw new ErroHttp(400, 'Uma das fotos não pôde ser lida. Envie imagens JPG, PNG ou WebP.')
  }
}

export async function gravarFotos(petId: string, fotos: Buffer[]): Promise<string[]> {
  const caminhos = fotos.map((_, i) => `${petId}/${i + 1}.jpg`)
  const envios = await Promise.all(caminhos.map((c, i) => bucket().upload(c, fotos[i]!, { contentType: 'image/jpeg' })))
  const falha = envios.find((e) => e.error)
  if (falha) {
    await apagarFotos(caminhos)
    throw falha.error
  }
  return caminhos
}

export async function apagarFotos(caminhos: string[]) {
  // O Storage aceita até 1000 caminhos por chamada.
  for (let i = 0; i < caminhos.length; i += 1000) {
    const { error } = await bucket().remove(caminhos.slice(i, i + 1000))
    if (error) throw error
  }
}

export async function assinarFotos(caminhos: string[], segundos = 3600): Promise<Map<string, string>> {
  if (!caminhos.length) return new Map()
  const { data, error } = await bucket().createSignedUrls(caminhos, segundos)
  if (error) throw error
  return new Map(data.flatMap((f) => (f.path && f.signedUrl ? [[f.path, f.signedUrl] as const] : [])))
}
