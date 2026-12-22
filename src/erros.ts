import type { ErrorRequestHandler } from 'express'
import multer from 'multer'
import { z } from 'zod'

export class ErroHttp extends Error {
  status: number
  constructor(status: number, mensagem: string) {
    super(mensagem)
    this.status = status
  }
}

export const tratarErros: ErrorRequestHandler = (erro, _req, res, _next) => {
  if (erro instanceof ErroHttp) return void res.status(erro.status).json({ erro: erro.message })
  if (erro instanceof z.ZodError) {
    const { fieldErrors } = z.flattenError(erro)
    return void res.status(400).json({ erro: 'Confira os dados informados.', campos: fieldErrors })
  }
  if (erro instanceof multer.MulterError) {
    return void res.status(400).json({ erro: 'Envie de 1 a 3 fotos de até 10 MB cada.' })
  }
  // `expose` só existe nos erros do próprio Express (JSON inválido, corpo grande demais); os do Supabase também têm status.
  if (erro?.expose) return void res.status(erro.status).json({ erro: 'Requisição inválida.' })
  console.error(erro)
  res.status(500).json({ erro: 'Erro inesperado. Tente novamente.' })
}
