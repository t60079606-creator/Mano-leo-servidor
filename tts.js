// Mano Léo — voz neural brasileira (pt-BR) gerada no servidor.
// Usa a biblioteca msedge-tts (serviço de voz do Microsoft Edge, sem chave
// paga). A voz do navegador é robótica; aqui a fala vira MP3 de verdade e o
// jogo só toca o áudio. Se o serviço falhar, devolve null e o jogo usa a
// legenda/voz reserva — a live nunca trava por causa da voz.
//
// Trocar a voz: variável de ambiente MANO_LEO_VOZ (padrão pt-BR-AntonioNeural,
// masculina brasileira). Ritmo/tom: MANO_LEO_RITMO (padrão 1.08, um pouco mais
// rápido) e MANO_LEO_TOM (padrão +8%, um pouco mais alto) — jeitinho de
// malandro animado, sem ficar caricato.

const fs = require('fs');
const crypto = require('crypto');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const VOZ = process.env.MANO_LEO_VOZ || 'pt-BR-AntonioNeural';
const RITMO = Number(process.env.MANO_LEO_RITMO) || 1.08;
const TOM = process.env.MANO_LEO_TOM || '+8%';
const FORMATO = OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3; // 48 kbps
const BITRATE = 48000;
const TIMEOUT_MS = 10000;
const MAX_CACHE = 300; // frases repetidas não são geradas de novo
const MAX_PARALELO = 4; // gerações ao mesmo tempo (prefetch da fila)
let gerandoAgora = 0;
const esperandoVez = [];   // fila FIFO de quem aguarda vaga de geração
const emAndamento = new Map(); // chave -> Promise (não gera a mesma frase 2x)

function pegarVaga() {
  if (gerandoAgora < MAX_PARALELO) { gerandoAgora += 1; return Promise.resolve(); }
  return new Promise((resolve) => esperandoVez.push(resolve));
}
function soltarVaga() {
  const proximo = esperandoVez.shift();
  if (proximo) proximo(); // passa a vaga direto, sem diminuir o contador
  else gerandoAgora -= 1;
}

const cache = new Map(); // chave -> { audioBase64, duracaoMs }

function escaparXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  }[c]));
}

function criarTts() {
  // Em ambientes atrás de proxy (como este), a conexão de voz precisa passar
  // pelo proxy e confiar na autoridade certificadora dele. Fora daqui, sem
  // variáveis de proxy, conecta direto.
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY ||
    process.env.http_proxy || process.env.HTTP_PROXY;
  const opcoes = { connectionTimeoutMs: 6000, synthesisTimeoutMs: TIMEOUT_MS };
  if (proxy) {
    try {
      const { HttpsProxyAgent } = require('https-proxy-agent');
      const caPath = process.env.SSL_CERT_FILE || process.env.NODE_EXTRA_CA_CERTS;
      const ca = caPath && fs.existsSync(caPath) ? fs.readFileSync(caPath) : undefined;
      opcoes.agent = new HttpsProxyAgent(proxy, ca ? { ca } : undefined);
    } catch (e) { /* sem agente, tenta direto */ }
  }
  return new MsEdgeTTS(opcoes);
}

// Gera o áudio da fala. Retorna { audioBase64, audioMime, duracaoMs, voz }
// ou null se o serviço de voz falhar (o jogo usa legenda/voz reserva).
// opcoes.ritmo: acelera um pouco quando a fila de comentários cresce.
// Chamadas simultâneas com a mesma frase compartilham uma geração só, e
// até MAX_PARALELO frases são geradas em paralelo (prefetch), para a
// próxima fala já estar pronta quando a atual terminar de tocar.
async function gerarAudio(texto, opcoes) {
  const limpo = String(texto || '').trim().slice(0, 400);
  if (!limpo) return null;
  const ritmo = Number(opcoes && opcoes.ritmo) || RITMO;

  const chave = crypto.createHash('sha1')
    .update(`${VOZ}|${ritmo}|${TOM}|${limpo}`).digest('hex');
  const guardado = cache.get(chave);
  if (guardado) {
    cache.delete(chave);
    cache.set(chave, guardado); // mantém os mais usados
    return guardado;
  }
  if (emAndamento.has(chave)) return emAndamento.get(chave);

  const promessa = (async () => {
    await pegarVaga();
    try {
      const tts = criarTts();
      await tts.setMetadata(VOZ, FORMATO);
      const { audioStream } = tts.toStream(escaparXml(limpo), { rate: ritmo, pitch: TOM });
      const buffer = await new Promise((resolve, reject) => {
        const pedacos = [];
        const timer = setTimeout(() => reject(new Error('tempo esgotado na voz')), TIMEOUT_MS);
        audioStream.on('data', (d) => pedacos.push(d));
        audioStream.on('error', (e) => { clearTimeout(timer); reject(e); });
        audioStream.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(pedacos)); });
      });
      if (!buffer || buffer.length < 1000) return null; // áudio vazio/curto demais
      const resultado = {
        audioBase64: buffer.toString('base64'),
        audioMime: 'audio/mpeg',
        duracaoMs: Math.round((buffer.length * 8 * 1000) / BITRATE),
        voz: VOZ,
      };
      cache.set(chave, resultado);
      while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      return resultado;
    } catch (e) {
      console.log(`[voz] Não consegui gerar o áudio (${e.message}). A fala vai só com texto.`);
      return null;
    } finally {
      soltarVaga();
      emAndamento.delete(chave);
    }
  })();
  emAndamento.set(chave, promessa);
  return promessa;
}

module.exports = { gerarAudio, VOZ };
