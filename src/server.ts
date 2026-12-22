import { app } from './app.ts'
import { env } from './env.ts'

app.listen(env.PORT, (erro) => {
  if (erro) throw erro
  console.log(`API do Rede Pet na porta ${env.PORT}`)
})
