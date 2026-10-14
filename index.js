// Encaminha (encaminhamento nativo do WhatsApp) tudo que o canal "Anuncio do dia" postar para um grupo.
// Uso: node index.js            -> roda o encaminhador
//      node index.js --listar   -> lista seus grupos e o ID do canal, depois sai
//      node index.js --ultimo   -> encaminha o último post do canal, depois sai
import makeWASocket, {
  useMultiFileAuthState, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion,
  generateForwardMessageContent, generateWAMessageFromContent, getContentType, normalizeMessageContent, proto,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import { readFileSync } from 'node:fs'

const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url)))
const LISTAR = process.argv.includes('--listar')
const ULTIMO = process.argv.includes('--ultimo')
const logger = pino({ level: 'silent' })
const jaEnviadas = new Set()
const inicioBot = Math.floor(Date.now() / 1000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let canalJid = null
let nomeCanal = null
let grupoJid = null

async function resolverAlvos(sock) {
  const codigo = config.linkDoCanal.split('/channel/')[1]?.split(/[?#/]/)[0]
  if (!codigo) throw new Error('linkDoCanal inválido no config.json')
  const canal = await sock.newsletterMetadata('invite', codigo)
  if (!canal) throw new Error('Canal não encontrado — confira o link')
  canalJid = canal.id
  nomeCanal = canal.thread_metadata?.name?.text ?? canal.id

  const grupos = Object.values(await sock.groupFetchAllParticipating())
  if (LISTAR) {
    console.log(`\nCanal: ${nomeCanal}  ->  ${canalJid}\n\nSeus grupos:`)
    for (const g of grupos) console.log(`  - ${g.subject}  (${g.id})`)
    process.exit(0)
  }
  // grupoId tem prioridade (nomes podem se repetir, ex.: comunidade e grupo de avisos)
  const grupo = config.grupoId
    ? grupos.find((g) => g.id === config.grupoId)
    : grupos.find((g) => g.subject.trim() === config.nomeDoGrupo.trim())
  if (!grupo) throw new Error(`Grupo "${config.grupoId ?? config.nomeDoGrupo}" não encontrado. Rode com --listar para ver os nomes.`)
  grupoJid = grupo.id

  // Garante que a conta segue o canal, senão as postagens não chegam
  try { await sock.newsletterFollow(canalJid) } catch {}
  console.log(`✅ Ouvindo "${nomeCanal}" e encaminhando para "${grupo.subject}"`)
}

const TIPOS_MIDIA = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage']

// Cabeçalho "Encaminhado" + vínculo com o canal (igual ao encaminhar do app)
function infoEncaminhado(msg) {
  return {
    isForwarded: true,
    forwardingScore: 1,
    forwardedNewsletterMessageInfo: {
      newsletterJid: canalJid,
      serverMessageId: Number(msg.key.server_id) || undefined,
      newsletterName: nomeCanal,
    },
  }
}

// Encaminha o post do canal usando a mecânica nativa de encaminhamento
async function encaminhar(sock, msg) {
  const conteudo = normalizeMessageContent(msg.message)
  const tipo = conteudo && getContentType(conteudo)
  if (!tipo) return null

  const ehMidia = TIPOS_MIDIA.includes(tipo)
  if (tipo === 'conversation' || tipo === 'extendedTextMessage' || (ehMidia && conteudo[tipo].mediaKey?.length)) {
    const fwd = generateForwardMessageContent({ ...msg, message: conteudo }, true)
    const chave = Object.keys(fwd)[0]
    fwd[chave].contextInfo = infoEncaminhado(msg)
    const novo = generateWAMessageFromContent(grupoJid, fwd, { userJid: sock.user.id })
    await sock.relayMessage(grupoJid, novo.message, { messageId: novo.key.id })
    return chave
  }

  // Mídia de canal sem mediaKey não pode ser repassada crua para um grupo:
  // reenvia o arquivo, mas mantendo o cabeçalho de encaminhado do canal
  if (!ehMidia) return null // enquetes, reações, edições etc. são ignoradas
  const m = conteudo[tipo]
  // Mídia de canal fica sem criptografia no servidor: baixa direto pela URL
  let arquivo
  if (m.mediaKey?.length) {
    arquivo = await downloadMediaMessage({ ...msg, message: conteudo }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
  } else {
    const res = await fetch(m.url || `https://mmg.whatsapp.net${m.directPath}`)
    if (!res.ok) throw new Error(`download da mídia falhou (${res.status})`)
    arquivo = Buffer.from(await res.arrayBuffer())
  }
  const envio = {
    imageMessage: { image: arquivo, caption: m.caption ?? '' },
    videoMessage: { video: arquivo, caption: m.caption ?? '' },
    audioMessage: { audio: arquivo, mimetype: m.mimetype, ptt: !!m.ptt },
    documentMessage: { document: arquivo, mimetype: m.mimetype, fileName: m.fileName ?? 'arquivo', caption: m.caption ?? '' },
    stickerMessage: { sticker: arquivo },
  }[tipo]
  await sock.sendMessage(grupoJid, { ...envio, contextInfo: infoEncaminhado(msg) })
  return `${tipo} (reenviado)`
}

// Busca os posts recentes do canal e devolve o mais novo no formato de mensagem recebida
async function buscarUltimoPost(sock) {
  // (sock.newsletterFetchMessages da 6.7.24 fica sem resposta; essa consulta é a que o WhatsApp atende)
  const resposta = await sock.query({
    tag: 'iq',
    attrs: { id: sock.generateMessageTag(), type: 'get', xmlns: 'newsletter', to: 's.whatsapp.net' },
    content: [{ tag: 'messages', attrs: { type: 'jid', jid: canalJid, count: '10' } }],
  })
  const posts = []
  const varrer = (no) => {
    if (!no || typeof no !== 'object') return
    if (no.tag === 'message' && no.attrs?.server_id) posts.push(no)
    if (Array.isArray(no.content)) no.content.forEach(varrer)
  }
  varrer(resposta)

  for (const no of posts.sort((a, b) => Number(b.attrs.server_id) - Number(a.attrs.server_id))) {
    const plaintext = Array.isArray(no.content) && no.content.find((c) => c.tag === 'plaintext')
    if (!plaintext?.content) continue
    const bytes = typeof plaintext.content === 'string' ? Buffer.from(plaintext.content, 'binary') : Buffer.from(plaintext.content)
    return {
      key: { remoteJid: canalJid, id: no.attrs.id ?? no.attrs.server_id, server_id: no.attrs.server_id, fromMe: false },
      message: proto.Message.decode(bytes),
      messageTimestamp: Number(no.attrs.t),
    }
  }
  return null
}

async function iniciar() {
  const { state, saveCreds } = await useMultiFileAuthState('./sessao')
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({ version, auth: state, logger })
  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nEscaneie o QR no WhatsApp > Aparelhos conectados > Conectar aparelho:\n')
      qrcode.generate(qr, { small: true })
    }
    if (connection === 'open') {
      try { await resolverAlvos(sock) } catch (e) { console.error('❌', e.message); process.exit(1) }
      if (ULTIMO) {
        try {
          const post = await buscarUltimoPost(sock)
          if (!post) throw new Error('Nenhum post encontrado no canal')
          const tipo = await encaminhar(sock, post)
          const quando = new Date(post.messageTimestamp * 1000).toLocaleString('pt-BR')
          console.log(tipo ? `Encaminhado: ${tipo} (post de ${quando})` : `Post de ${quando} é de um tipo que não dá pra encaminhar`)
        } catch (e) { console.error('❌', e.message) }
        await sleep(2000)
        process.exit(0)
      }
    }
    if (connection === 'close') {
      const codigo = lastDisconnect?.error?.output?.statusCode
      if (codigo === DisconnectReason.loggedOut) {
        console.log('Sessão desconectada. Apague a pasta "sessao" e rode de novo para parear.')
        process.exit(1)
      }
      console.log('Conexão caiu, reconectando...')
      setTimeout(iniciar, 5000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!canalJid || !grupoJid) return
    for (const msg of messages) {
      if (msg.key.remoteJid !== canalJid) continue
      // Posts de canal podem chegar como 'notify' ou 'append' (notificação de canal);
      // no 'append' só vale o que foi postado depois que o bot ligou
      if (type !== 'notify' && Number(msg.messageTimestamp) < inicioBot) continue
      const id = msg.key.id // mesmo id nos dois caminhos, evita encaminhar em dobro
      if (jaEnviadas.has(id)) continue
      jaEnviadas.add(id)
      try {
        await sleep((config.atrasoSegundos ?? 3) * 1000)
        const tipo = await encaminhar(sock, msg)
        if (!tipo) continue
        console.log(`[${new Date().toLocaleTimeString('pt-BR')}] Encaminhado: ${tipo}`)
      } catch (e) {
        console.error('Falha ao encaminhar:', e.message)
      }
    }
  })
}

iniciar()
