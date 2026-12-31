// Mano Léo — servidor do jogo interativo de live no TikTok
// Escuta a live pelo @, gera as falas do Mano Léo e manda para o jogo (WebSocket).
//
// Como ligar:  npm install  (uma vez)  depois  npm start
// Porta: variável de ambiente PORT (padrão 3000)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket: WsClient } = require('ws');
const { TikTokLiveConnection, WebcastEvent, ControlEvent, SignConfig } = require('tiktok-live-connector');
const { gerarResposta, falaAbertura, temConteudoBloqueado, IDIOMA } = require('./brain');
const { gerarAudio, VOZ } = require('./tts');

const VERSAO_SERVIDOR = '1.6';
const PORT = process.env.PORT || 3000;
const MAX_CLIENTS = 20;           // limite de jogos conectados ao mesmo tempo
const MAX_USERNAME_LEN = 30;
// v1.6 (pedido do João): ler TODOS os comentários, sem repetir e sem demora.
// Sem teto por minuto, sem amostragem e sem respiro que pula comentário:
// todo comentário válido entra na fila e é respondido na ordem. A fila é
// grande e o áudio das próximas falas é gerado em paralelo (prefetch)
// enquanto a atual toca no aplicativo. Comentário nunca é descartado;
// se a fila crescer, as respostas ficam mais curtas e a voz acelera um
// pouco, em vez de pular gente. Só boas-vindas/curtida/chamada (prioridade
// baixa) podem sair da fila se ela lotar de comentários.
const MAX_FILA_FALAS = 300;         // fila grande; comentário nunca é descartado
const INTERVALO_MIN_FALA_MS = 120;  // só o respiro para enviar a próxima fala
const LIVE_PARADA_MS = 180000;      // 3 min sem atividade para pensar em chamada
const INTERVALO_MIN_CHAMADA_MS = 240000; // no mínimo 4 min entre chamadas
const JANELA_DEDUP_COMENTARIO_MS = 45000; // mesmo comentário de novo em 45s = duplicado
const COOLDOWN_CURTIDA_MS = 120000; // agradecer curtidas no máximo a cada 2 min
const COOLDOWN_ENTRADA_MS = 25000;  // boas-vindas no máximo a cada 25s (live pequena percebe)
const JANELA_AGRUPAR_ENTRADA_MS = 5000; // espera 5s juntando quem entra junto p/ cumprimentar de uma vez

// ---------- Anti-bloqueio do TikTok / assinatura ----------
// Causa do bloqueio ("TikTok barrou a leitura"): sem chave própria, a
// assinatura da conexão usa a cota anônima compartilhada do IP do servidor
// (no Render gratuito esse IP é dividido com muita gente e a cota vive
// esgotada). E tentar conectar a cada 5-30s, mesmo com a live fechada,
// queimava essa cota e piorava o bloqueio.
// Correção em três frentes:
//  1. Detectar se a live está aberta direto no TikTok (endpoint público
//     api-live), sem gastar assinatura; só conectar de verdade quando a
//     live estiver aberta (status 2).
//  2. Chave gratuita própria do Euler Stream (plano Community, sem cartão):
//     vem da variável SIGN_API_KEY do servidor ou do campo no aplicativo.
//     Com ela, a cota é só dele, não a compartilhada do IP.
//  3. Nada de martelar: verificação a cada ~30s com variação, e espera
//     longa (1-5 min) quando o TikTok/serviço de assinatura barrar.
const CHAVE_ASSINATURA_ENV = (process.env.SIGN_API_KEY || process.env.EULER_API_KEY || '').trim();
const VERIFICACAO_LIVE_MS = 30000;      // checar se a live abriu a cada ~30s
const CACHE_DETECCAO_MS = 20000;        // reaproveitar detecção recente do mesmo @
const UA_NAVEGADOR = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
let chaveAssinaturaAtual = '';
let estadoChaveAtual = 'sem_chave'; // sem_chave | valida | invalida | nao_verificada
const cacheValidacaoChave = new Map(); // hash -> { estado, em }

// Limpa o que foi colado: tira espaços/quebras (colar pelo celular costuma
// trazer), aspas e prefixos tipo "x-api-key:" se ele copiar a linha inteira.
function limparChave(chave) {
  return String(chave || '')
    .replace(/^(x-api-key|api[ _-]?key|chave)\s*[:=]\s*/i, '')
    .replace(/[\s"']/g, '')
    .slice(0, 200);
}

// Valida a chave direto no Euler Stream (GET /accounts/me com x-api-key):
// 200 = válida; 401 "API Key is invalid" = colou errado (ex.: Account ID
// em vez da chave, ou chave incompleta). Sem isso, chave errada e cota
// esgotada pareciam o mesmo erro e ele ficava no escuro.
async function validarChave(chave) {
  const limpa = limparChave(chave);
  if (!limpa) return 'sem_chave';
  const hash = require('crypto').createHash('sha256').update(limpa).digest('hex');
  const cache = cacheValidacaoChave.get(hash);
  if (cache && Date.now() - cache.em < 10 * 60 * 1000) return cache.estado;
  let estado = 'nao_verificada';
  try {
    const resp = await fetch('https://api.eulerstream.com/accounts/me', {
      headers: { 'x-api-key': limpa, 'User-Agent': 'mano-leo-servidor/' + VERSAO_SERVIDOR },
      signal: AbortSignal.timeout(12000),
    });
    if (resp.status === 200) estado = 'valida';
    else if (resp.status === 401 || resp.status === 403) estado = 'invalida';
  } catch (e) { /* rede: não condena a chave */ }
  cacheValidacaoChave.set(hash, { estado, em: Date.now() });
  return estado;
}

function aplicarChaveAssinatura(chave) {
  const limpa = limparChave(chave);
  if (limpa === chaveAssinaturaAtual) return;
  chaveAssinaturaAtual = limpa;
  if (!limpa) return; // cliente sem chave nunca apaga a chave valida guardada
  try {
    SignConfig.apiKey = limpa;
    // A biblioteca guarda os clientes de assinatura em cache; sem limpar,
    // a chave nova só valeria depois de reiniciar o servidor.
    SignConfig.cachedInstances = undefined;
    log('Chave de assinatura própria configurada (cota só sua, sem compartilhar com o IP do servidor).');
  } catch (e) {
    log('Aviso: não consegui aplicar a chave de assinatura: ' + e.message);
  }
}
const MSG_CHAVE_INVALIDA = '🔑 A chave colada não é válida. Em eulerstream.com, abra ' +
  'Dashboard → API Keys, copie a chave com o botão de copiar e cole de novo aqui. ' +
  'Não é o Account ID nem a sua senha.';
if (CHAVE_ASSINATURA_ENV) {
  aplicarChaveAssinatura(CHAVE_ASSINATURA_ENV);
  validarChave(CHAVE_ASSINATURA_ENV).then((e) => { estadoChaveAtual = e; });
}

// Detecção direta no TikTok, sem passar pelo serviço de assinatura.
// Retorna { aoVivo, roomId } ou lança erro com .codigo ('bloqueado',
// 'nao_encontrado', 'rede') para a mensagem certa no aplicativo.
const cacheDeteccao = new Map(); // username -> { em, resultado }
async function detectarLive(username) {
  const cache = cacheDeteccao.get(username);
  if (cache && Date.now() - cache.em < CACHE_DETECCAO_MS) return cache.resultado;
  const url = 'https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=54&uniqueId=' +
    encodeURIComponent(username);
  let resp;
  try {
    resp = await fetch(url, {
      headers: {
        'User-Agent': UA_NAVEGADOR,
        'Accept-Language': 'pt-BR,pt;q=0.9',
        'Accept': 'application/json, text/plain, */*',
      },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    const erro = new Error('rede: ' + e.message); erro.codigo = 'rede'; throw erro;
  }
  if (resp.status === 403 || resp.status === 429) {
    const erro = new Error('TikTok respondeu HTTP ' + resp.status + ' na detecção');
    erro.codigo = 'bloqueado'; throw erro;
  }
  let dados = null;
  try { dados = await resp.json(); } catch (e) { /* corpo não é JSON */ }
  if (!dados || typeof dados.statusCode !== 'number') {
    const erro = new Error('resposta inesperada do TikTok (HTTP ' + resp.status + ')');
    erro.codigo = resp.status === 200 ? 'bloqueado' : 'rede'; throw erro;
  }
  if (dados.statusCode === 19881007) {
    const erro = new Error('usuário não encontrado'); erro.codigo = 'nao_encontrado'; throw erro;
  }
  if (dados.statusCode !== 0) {
    const erro = new Error('TikTok statusCode ' + dados.statusCode);
    erro.codigo = 'bloqueado'; throw erro;
  }
  const sala = dados.data && dados.data.liveRoom;
  const usuario = dados.data && dados.data.user;
  const statusSala = sala && typeof sala.status === 'number' ? sala.status
    : (usuario && typeof usuario.status === 'number' ? usuario.status : null);
  const roomId = (usuario && usuario.roomId) || (sala && sala.roomId) || '';
  // status 2 = ao vivo agora. O roomId sozinho não prova nada: ele continua
  // existindo depois que a live acaba (status 4 = encerrada).
  const resultado = { aoVivo: statusSala === 2 && !!roomId && roomId !== '0', roomId: String(roomId || '') };
  cacheDeteccao.set(username, { em: Date.now(), resultado });
  return resultado;
}

const CHECKLIST_DIRETRIZES = [
  'Diretrizes da LIVE do TikTok — checklist do criador:',
  '  1. Apareça na câmera e converse junto; o Mano Léo é personagem de IA e não toca a live sozinho.',
  '  2. Se precisar sair, pause a live; não deixe só a automação rodando.',
  '  3. Live e presentes são 18+. Marque conteúdo comercial se houver divulgação/venda.',
  '  4. Rotule o conteúdo gerado por IA nas configurações da live.',
  '  5. Você responde pelo que aparece/fala na live, inclusive comentários lidos em voz alta.',
];

function log(msg) {
  console.log(`[${new Date().toLocaleTimeString('pt-BR')}] ${msg}`);
}

// ---------- Página de teste ----------
// O upload pelo celular pode achatar a pasta public e deixar o index.html
// na raiz do repositório. Tenta os dois lugares e, se nenhum existir, usa
// uma página mínima embutida — página de teste ausente nunca derruba o
// servidor (WebSocket, voz e /saude continuam funcionando).
const PAGINA_MINIMA = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Servidor do Mano Léo</title>
</head>
<body style="font-family:sans-serif;background:#111;color:#eee;padding:24px;line-height:1.5">
<h1>Servidor do Mano Léo no ar! 🎤</h1>
<p>A página de teste completa não foi encontrada neste servidor, mas ele está
funcionando: o jogo pode conectar pelo WebSocket deste mesmo endereço.</p>
<p>Para conferir a saúde do servidor, abra <a href="/saude" style="color:#ffb347">/saude</a>.</p>
</body>
</html>`;

function carregarPaginaTeste() {
  const candidatos = [
    path.join(__dirname, 'public', 'index.html'),
    path.join(__dirname, 'index.html'),
  ];
  for (const caminho of candidatos) {
    try {
      return fs.readFileSync(caminho, 'utf8');
    } catch (e) { /* tenta o próximo lugar */ }
  }
  console.log('Aviso: página de teste (public/index.html) não encontrada; usando página mínima embutida.');
  return PAGINA_MINIMA;
}

const testPage = carregarPaginaTeste();

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(testPage);
  } else if (req.url === '/saude') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, servico: 'mano-leo', versao: VERSAO_SERVIDOR, clientes: wss.clients.size, voz: VOZ, chaveAssinatura: !!chaveAssinaturaAtual, chaveEstado: estadoChaveAtual }));
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado');
  }
});

// ---------- WebSocket (ponte para o jogo) ----------
// Protocolo:
//   Jogo -> servidor:  { "type": "connect", "username": "@usuario" }
//                       { "type": "disconnect" }
//                       { "type": "simulate_comment", "user": "fulano", "text": "oi" }  (teste)
//                       { "type": "simulate_gift", "user": "fulano", "giftName": "Rosa" } (teste)
//   Servidor -> jogo:  { "type": "status", "status": "procurando|ao_vivo|nao_encontrado|erro|desconectado", "message": "..." }
//                       { "type": "fala", "texto": "...", "motivo": "presente|saudacao|...", "user": "...", "idioma": "pt-BR",
//                         "audioBase64": "<MP3 da voz neural>", "audioMime": "audio/mpeg", "duracaoMs": 4200, "voz": "pt-BR-AntonioNeural" }
//                         (sem audioBase64 = serviço de voz falhou; o jogo usa legenda/voz reserva)
//                       { "type": "comment", "user": "...", "nickname": "...", "text": "..." }
//                       { "type": "gift", "user": "...", "giftName": "...", "count": 1, "diamonds": 0 }
//                       { "type": "like", "user": "...", "count": 1, "total": 0 }
//                       { "type": "join", "user": "...", "nickname": "..." }
//                       { "type": "viewers", "count": 0 }

const wss = new WebSocketServer({ server });

// Batimento: pinga cada jogo a cada 30s e derruba conexão morta em silêncio
// (celular que trocou de rede, Render que dormiu). Sem isso o jogo pode
// ficar preso achando que está conectado, sem receber status nenhum.
const batimento = setInterval(() => {
  wss.clients.forEach((cliente) => {
    if (cliente.isAlive === false) { cliente.terminate(); return; }
    cliente.isAlive = false;
    try { cliente.ping(); } catch (e) { /* fecha no próximo ciclo */ }
  });
}, 30000);
wss.on('close', () => clearInterval(batimento));

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function validUsername(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/^@/, '');
  if (!name || name.length > MAX_USERNAME_LEN) return null;
  if (!/^[A-Za-z0-9._]+$/.test(name)) return null;
  return name;
}

wss.on('connection', (ws) => {
  if (wss.clients.size > MAX_CLIENTS) {
    send(ws, { type: 'status', status: 'erro', message: 'Servidor cheio, tente de novo em instantes.' });
    ws.close();
    return;
  }

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  log('Um jogo conectou no servidor do Mano Léo.');
  // Confirma na hora que o servidor respondeu: o jogo distingue
  // "servidor não respondeu" de "live não encontrada".
  send(ws, { type: 'status', status: 'conectado_servidor', versaoServidor: VERSAO_SERVIDOR, message: 'Conectado no servidor do Mano Léo.' });
  let live = null;
  let reconnectTimer = null;
  let attempts = 0;
  let closed = false;
  let aoVivo = false;
  let ultimaAtividade = Date.now();
  let likesDesdeUltimaFala = 0;
  let entradasDesdeUltimaFala = 0;
  let ultimaChamada = 0;
  const comentariosVistos = new Map(); // chave -> horário (deduplicação)
  let ultimaFalaRespeito = 0;
  let ultimaFalaCurtida = 0;
  let ultimaFalaEntrada = 0;
  let nomesBoasVindas = [];    // quem entrou e ainda nao foi cumprimentado
  let timerBoasVindas = null;
  const cumprimentadosRecentes = new Map(); // user -> horario (nao repetir p/ quem sai e volta)
  let bloqueiosSeguidos = 0;   // quantas vezes seguidas o TikTok/assinatura barrou
  let opcoesConexao = {};     // chave de assinatura / cookie vindos do aplicativo
  let eulerWs = null;         // rota principal de leitura (Euler Stream)
  let eulerTimer = null;
  let comentariosLidos = 0;   // contador real de comentarios recebidos da live
  let eventosSemChat = 0;     // join/like/gift recebidos (prova que entrou na sala)
  let entrouNaSalaEm = 0;
  let avisouSemChat = false;
  let tentouReservaSemChat = false;
  let verificacoesFechada = 0; // deteccao disse fechada N vezes seguidas
  let ultimoUsername = '';

  // ----- Fila de falas: todos os comentários, sem descartar, sem demora -----
  // O áudio começa a ser gerado assim que a fala entra na fila (prefetch em
  // paralelo, com limite de concorrência no tts.js), e a fala é enviada ao
  // aplicativo assim que o áudio fica pronto — sem esperar a fala anterior
  // terminar de tocar. Quem enfileira a reprodução é o aplicativo, uma de
  // cada vez, então não atropela e não sobra espera morta entre falas.
  const filaFalas = [];
  let enviandoFala = false;

  function ritmoPorFila() {
    // Fila crescendo = voz um pouco mais rápida e respostas mais curtas,
    // para acompanhar o chat sem pular ninguém.
    if (filaFalas.length >= 10) return 1.38;
    if (filaFalas.length >= 5) return 1.28;
    if (filaFalas.length >= 2) return 1.18;
    return undefined; // ritmo padrão do tts.js
  }

  function enfileirarFala(fala, user, prioridade) {
    if (!fala || !fala.texto) return;
    const nivel = prioridade === true ? 3 : (Number(prioridade) || 1);
    const item = { texto: fala.texto, motivo: fala.motivo, user: user || '', nivel };
    // Prefetch: gera o áudio já, em paralelo com o que está tocando.
    item.audioPromise = gerarAudio(item.texto, { ritmo: ritmoPorFila() })
      .catch(() => null);
    // Presente/abertura na frente; comentário na frente de boas-vindas,
    // curtida e chamada. Dentro do mesmo nível, ordem de chegada.
    let pos = filaFalas.findIndex((f) => f.nivel < nivel);
    if (pos === -1) filaFalas.push(item); else filaFalas.splice(pos, 0, item);
    // Fila lotada: só sai fala de prioridade baixa (boas-vindas/curtida/
    // chamada). Comentário e presente nunca são descartados.
    while (filaFalas.length > MAX_FILA_FALAS) {
      const idxBaixa = filaFalas.map((f, i) => [f, i]).reverse()
        .find(([f]) => f.nivel < 2);
      if (!idxBaixa) break; // só comentários/presentes: deixa passar do teto
      filaFalas.splice(idxBaixa[1], 1);
    }
    processarFila();
  }

  async function processarFila() {
    if (enviandoFala || filaFalas.length === 0 || closed) return;
    const item = filaFalas.shift();
    enviandoFala = true;
    let audio = await item.audioPromise;
    if (!audio && filaFalas.length < 3) audio = await gerarAudio(item.texto).catch(() => null);
    if (closed) { enviandoFala = false; return; }
    const evento = {
      type: 'fala', texto: item.texto, motivo: item.motivo, user: item.user, idioma: IDIOMA,
      filaRestante: filaFalas.length,
    };
    if (audio) {
      evento.audioBase64 = audio.audioBase64;
      evento.audioMime = audio.audioMime;
      evento.duracaoMs = audio.duracaoMs;
      evento.voz = audio.voz;
    }
    send(ws, evento);
    log(`Mano Léo falou (${item.motivo}${audio ? ', com voz neural' : ', só texto'}; fila: ${filaFalas.length}): ${item.texto}`);
    // Não espera a fala tocar: manda a próxima assim que o áudio dela
    // estiver pronto. O aplicativo toca uma de cada vez, sem atropelar.
    setTimeout(() => { enviandoFala = false; processarFila(); }, INTERVALO_MIN_FALA_MS);
  }

  // Deduplicação: o mesmo comentário pode chegar duas vezes (rota Euler +
  // reserva, reconexão reentregando eventos). Identidade = ID do evento
  // quando houver; senão usuário + texto normalizado numa janela de 45s.
  // Pessoas diferentes dizendo a mesma coisa NÃO são deduplicadas, e a
  // mesma pessoa repetindo depois da janela é respondida de novo.
  function comentarioDuplicado(evento) {
    const agora = Date.now();
    for (const [k, t] of comentariosVistos) {
      if (agora - t > JANELA_DEDUP_COMENTARIO_MS) comentariosVistos.delete(k);
    }
    const textoNorm = String(evento.text || '').toLowerCase().trim()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    const chave = evento.eventId
      ? 'id:' + evento.eventId
      : 'ut:' + String(evento.user || evento.nickname || '').toLowerCase() + '|' + textoNorm;
    if (comentariosVistos.has(chave)) return true;
    comentariosVistos.set(chave, agora);
    if (comentariosVistos.size > 2000) {
      const maisAntiga = comentariosVistos.keys().next().value;
      comentariosVistos.delete(maisAntiga);
    }
    return false;
  }

  function reagir(evento, prioridade) {
    ultimaAtividade = Date.now();
    if (evento.type === 'comment') {
      // TODOS os comentários válidos são respondidos, na ordem, sem teto
      // por minuto e sem amostragem. Com fila grande, a resposta encurta.
      const fala = gerarResposta(evento, { curta: filaFalas.length >= 2 });
      if (!fala) return;
      if (fala.motivo === 'respeito') {
        // Pedido de respeito no máximo 1x/min, para não virar spam.
        if (Date.now() - ultimaFalaRespeito < 60000) return;
        ultimaFalaRespeito = Date.now();
        enfileirarFala(fala, evento.user, 1);
        return;
      }
      enfileirarFala(fala, evento.user, 2);
      return;
    }
    // Boas-vindas/curtida/chamada não competem com comentário: se a fila
    // já tem comentários esperando, elas esperam a próxima oportunidade.
    if (prioridade !== true && filaFalas.some((f) => f.nivel >= 2)) return;
    const fala = gerarResposta(evento);
    if (fala) enfileirarFala(fala, evento.user, prioridade);
  }

  // ----- Frases de chamada quando a live está parada -----
  const chamadaTimer = setInterval(() => {
    if (closed || !aoVivo) return;
    const agora = Date.now();
    // Chamada leve (só convite para conversar), espaçada por minutos e
    // nunca em loop: exige live parada e intervalo mínimo desde a última.
    if (agora - ultimaAtividade >= LIVE_PARADA_MS &&
        agora - ultimaChamada >= INTERVALO_MIN_CHAMADA_MS &&
        filaFalas.length === 0 && !enviandoFala) {
      ultimaChamada = agora;
      reagir({ type: 'chamada' }, false);
    }
  }, 30000);

  function stopLive() {
    if (timerBoasVindas) { clearTimeout(timerBoasVindas); timerBoasVindas = null; nomesBoasVindas = []; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (eulerTimer) { clearTimeout(eulerTimer); eulerTimer = null; }
    aoVivo = false;
    if (eulerWs) {
      try { eulerWs.removeAllListeners(); eulerWs.close(); } catch (e) { /* ja fechado */ }
      eulerWs = null;
    }
    if (live) {
      try { live.disconnect(); } catch (e) { /* já desconectado */ }
      live = null;
    }
  }

  // ----- Boas-vindas a quem entra -----
  // Antes (v1.4) so cumprimentava depois de 5 entradas E 2 min de espera:
  // numa live pequena isso quase nunca acontecia e parecia que ele ignorava
  // quem entrava. Agora: junta quem entra numa janela de 5s e cumprimenta
  // pelo nome (ate 3 nomes; mais que isso vira "e a galera que ta chegando"),
  // no maximo uma boas-vindas a cada 25s, prioridade baixa (presente e
  // comentario passam na frente). Sem nome no evento, saudacao generica.
  function agendarBoasVindas(evento) {
    const chave = String(evento.user || evento.nickname || '').toLowerCase();
    const agora = Date.now();
    if (chave) {
      const ultimo = cumprimentadosRecentes.get(chave) || 0;
      if (agora - ultimo < 10 * 60 * 1000) return; // saiu e voltou: nao repetir
      cumprimentadosRecentes.set(chave, agora);
      if (cumprimentadosRecentes.size > 500) {
        for (const [k, t] of cumprimentadosRecentes) if (agora - t > 10 * 60 * 1000) cumprimentadosRecentes.delete(k);
      }
    }
    const nome = String(evento.nickname || evento.user || '').trim();
    if (nome && !nomesBoasVindas.some((n) => n.toLowerCase() === nome.toLowerCase())) {
      nomesBoasVindas.push(nome);
    } else if (!nome && nomesBoasVindas.length === 0) {
      nomesBoasVindas.push(''); // entrada sem nome: saudacao generica
    }
    if (timerBoasVindas) return; // ja tem flush marcado; so acumula nomes
    const esperaCooldown = Math.max(0, COOLDOWN_ENTRADA_MS - (agora - ultimaFalaEntrada));
    const espera = Math.max(JANELA_AGRUPAR_ENTRADA_MS, esperaCooldown);
    timerBoasVindas = setTimeout(() => {
      timerBoasVindas = null;
      if (closed || nomesBoasVindas.length === 0) { nomesBoasVindas = []; return; }
      const nomes = nomesBoasVindas.filter(Boolean).slice(0, 3);
      const extras = nomesBoasVindas.filter(Boolean).length > 3;
      nomesBoasVindas = [];
      ultimaFalaEntrada = Date.now();
      entradasDesdeUltimaFala = 0;
      const fala = gerarResposta({ type: 'join', nomes, extras, nickname: nomes[0] || '' });
      if (fala) enfileirarFala(fala, nomes[0] || '', 1); // prioridade baixa
    }, espera);
  }

  // ----- Eventos da live (vale para as duas rotas de leitura) -----
  function tratarEventoLive(evento) {
    if (evento.type === 'comment') {
      if (comentarioDuplicado(evento)) {
        log('Comentário duplicado ignorado (mesmo evento entregue de novo).');
        return;
      }
      comentariosLidos += 1;
      evento.comentariosLidos = comentariosLidos;
      if (!temConteudoBloqueado(evento.text)) send(ws, evento);
      reagir(evento, false);
      return;
    }
    if (evento.type === 'gift') {
      eventosSemChat += 1;
      send(ws, evento);
      if (evento.repeatEnd === false) { ultimaAtividade = Date.now(); return; }
      reagir(evento, true);
      return;
    }
    if (evento.type === 'like') {
      eventosSemChat += 1;
      send(ws, evento);
      ultimaAtividade = Date.now();
      likesDesdeUltimaFala += evento.count || 1;
      if (likesDesdeUltimaFala >= 50 && Date.now() - ultimaFalaCurtida >= COOLDOWN_CURTIDA_MS) {
        likesDesdeUltimaFala = 0;
        ultimaFalaCurtida = Date.now();
        reagir(evento, false);
      }
      return;
    }
    if (evento.type === 'join') {
      eventosSemChat += 1;
      send(ws, evento);
      ultimaAtividade = Date.now();
      agendarBoasVindas(evento);
      return;
    }
    if (evento.type === 'viewers') {
      send(ws, { type: 'viewers', count: evento.count || 0, comentariosLidos });
    }
  }

  function marcarAoVivo(username, roomId, rota) {
    const primeiraVez = !aoVivo;
    aoVivo = true;
    attempts = 0;
    bloqueiosSeguidos = 0;
    verificacoesFechada = 0;
    entrouNaSalaEm = Date.now();
    avisouSemChat = false;
    ultimaAtividade = Date.now();
    log(`Conectado na live de @${username} pela rota ${rota}! Sala ${roomId || ''}`);
    send(ws, {
      type: 'status', status: 'ao_vivo', comentariosLidos,
      message: `Conectado na live de @${username}. O Mano Léo já está ouvindo os comentários!`,
      roomId: roomId || null,
    });
    if (primeiraVez) {
      CHECKLIST_DIRETRIZES.forEach((linha) => log(linha));
      enfileirarFala(falaAbertura(), '', true);
    }
  }

  // Vigia do chat: entrou na sala, join/like chegam, mas nenhum comentario
  // em 2 minutos = a rota nao esta entregando chat. Avisa a verdade e tenta
  // a outra rota uma vez, em vez de fingir que esta lendo.
  const vigiaChatTimer = setInterval(() => {
    if (closed || !aoVivo || avisouSemChat) return;
    if (Date.now() - entrouNaSalaEm < 120000) return;
    if (comentariosLidos > 0 || eventosSemChat === 0) return;
    avisouSemChat = true;
    log('Na sala ha 2 min, eventos chegam, mas nenhum comentario. Tentando a outra rota de leitura.');
    send(ws, {
      type: 'status', status: 'ao_vivo', comentariosLidos,
      message: '⚠️ Entrei na sua live, mas os comentários ainda não estão chegando aqui. ' +
        'Estou trocando a rota de leitura para resolver — continua a live que eu te aviso.',
    });
    if (!tentouReservaSemChat && ultimoUsername) {
      tentouReservaSemChat = true;
      const u = ultimoUsername;
      stopLive();
      conectarNaSala(u, '');
    }
  }, 15000);

  async function connectLive(username) {
    ultimoUsername = username;
    stopLive();
    attempts += 1;
    send(ws, { type: 'status', status: 'procurando', message: `Procurando a live de @${username}...` });
    log(`Verificando se @${username} está ao vivo (tentativa ${attempts})...`);
    let deteccao;
    try {
      deteccao = await detectarLive(username);
    } catch (err) {
      if (closed) return;
      log(`Detecção de @${username} falhou: ${err.message}`);
      if (err.codigo === 'nao_encontrado') {
        bloqueiosSeguidos = 0;
        const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
        send(ws, {
          type: 'status', status: 'erro', acao: 'corrigir_arroba',
          message: `Não achei a conta @${username}. Confira o @ nos Controles e conecte de novo.`,
        });
        return;
      } else if (err.codigo === 'bloqueado') {
        bloqueiosSeguidos += 1;
        const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
        send(ws, {
          type: 'status', status: 'erro', proximaTentativaSeg: esperaSeg,
          message: `⏳ O TikTok pediu uma pausa na verificação. Tentando de novo em ${esperaSeg}s. ` +
            ((opcoesConexao.signApiKey || CHAVE_ASSINATURA_ENV) ? '' : 'Sua chave gratuita do Euler Stream no aplicativo ajuda nisso.'),
        });
      } else {
        const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
        send(ws, {
          type: 'status', status: 'erro', proximaTentativaSeg: esperaSeg,
          message: `Não consegui falar com o TikTok agora para verificar @${username}. Tentando de novo em ${esperaSeg}s...`,
        });
      }
      scheduleReconnect(username);
      return;
    }
    if (closed) return;
    if (!deteccao.aoVivo) {
      bloqueiosSeguidos = 0;
      verificacoesFechada += 1;
      const chave = opcoesConexao.signApiKey || CHAVE_ASSINATURA_ENV;
      // A deteccao direta as vezes diz "fechada" com a live aberta (falso
      // negativo visto em teste real). Com chave, a cada 3a verificacao
      // tenta entrar pela rota Euler mesmo assim, sem martelar.
      if (chave && verificacoesFechada % 3 === 0) {
        log(`Deteccao disse fechada, mas vou conferir pela rota Euler (@${username}).`);
        const entrou = await conectarEuler(username, chave);
        if (entrou || closed) return;
      }
      const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
      log(`@${username} não está ao vivo. Verifico de novo em ${esperaSeg}s (sem gastar assinatura).`);
      send(ws, {
        type: 'status', status: 'nao_encontrado', proximaTentativaSeg: esperaSeg,
        message: `@${username} não está ao vivo agora. Continuo procurando a cada ${esperaSeg}s.`,
      });
      scheduleReconnect(username);
      return;
    }
    verificacoesFechada = 0;
    log(`@${username} está AO VIVO (sala ${deteccao.roomId}). Conectando para escutar...`);
    const chave = opcoesConexao.signApiKey || CHAVE_ASSINATURA_ENV;
    if (chave) {
      const entrou = await conectarEuler(username, chave);
      if (entrou || closed) return;
      log('Rota Euler nao entrou; tentando a rota reserva.');
    }
    conectarNaSala(username, deteccao.roomId);
  }


  // ----- Rota principal de leitura: WebSocket gerenciado do Euler Stream -----
  // Causa do "nao le os comentarios" (v1.3): a rota antiga (assinatura +
  // socket direto no TikTok) entrava na sala e recebia join/like/gift, mas
  // NAO entregava WebcastChatMessage — testado em lives reais grandes e
  // interativas: centenas de entradas/curtidas, zero comentarios. A rota
  // gerenciada do Euler (ws.eulerstream.com) entrega os eventos decodificados
  // em JSON, incluindo o chat, usando a mesma chave gratuita dele.
  function usuarioDoEvento(d) {
    const u = (d && (d.user || d.userInfo || d.sender)) || {};
    return {
      user: String(u.uniqueId || u.unique_id || u.displayId || d.uniqueId || ''),
      nickname: String(u.nickname || u.nickName || u.displayName || d.nickname || ''),
    };
  }

  function tratarMensagemEuler(tipo, d) {
    if (!d || typeof d !== 'object') return;
    const quem = usuarioDoEvento(d);
    if (tipo === 'WebcastChatMessage') {
      tratarEventoLive({ type: 'comment', user: quem.user, nickname: quem.nickname,
        eventId: String(d.msgId || d.messageId || (d.common && d.common.msgId) || d.id || ''),
        text: String(d.comment || d.text || d.content || '') });
    } else if (tipo === 'WebcastGiftMessage') {
      const g = d.giftDetails || d.gift || {};
      tratarEventoLive({ type: 'gift', user: quem.user, nickname: quem.nickname,
        giftName: g.giftName || g.name || d.giftName || 'presente',
        count: d.repeatCount || d.count || 1,
        diamonds: g.diamondCount || d.diamondCount || 0,
        repeatEnd: d.repeatEnd });
    } else if (tipo === 'WebcastLikeMessage') {
      tratarEventoLive({ type: 'like', user: quem.user,
        count: d.likeCount || d.count || 1, total: d.totalLikeCount || d.total || 0 });
    } else if (tipo === 'WebcastMemberMessage') {
      tratarEventoLive({ type: 'join', user: quem.user, nickname: quem.nickname });
    } else if (tipo === 'WebcastRoomUserSeqMessage' || tipo === 'WebcastRoomUserMessage') {
      tratarEventoLive({ type: 'viewers',
        count: d.viewerCount || d.totalUser || d.total || d.count || 0 });
    }
    // WebcastSocialMessage e seguir/compartilhar, NAO entrada na sala:
    // quem entra chega como WebcastMemberMessage. Mapear social como join
    // cumprimentava gente que nao tinha acabado de entrar.
  }

  // Tenta entrar pela rota Euler. Resolve true se entrou na sala; false se
  // nao entrou (offline, chave recusada, timeout) para quem chamou decidir
  // a reserva/espera. Nunca fica pendurado sem resposta.
  function conectarEuler(username, chave) {
    return new Promise((resolve) => {
      stopLive();
      send(ws, { type: 'status', status: 'entrando',
        message: `✅ Live de @${username} encontrada! Entrando na sala...` });
      log(`Entrando na live de @${username} pela rota Euler Stream...`);
      const url = 'wss://ws.eulerstream.com?uniqueId=' + encodeURIComponent(username) +
        '&apiKey=' + encodeURIComponent(chave);
      let resolvido = false;
      let entrou = false;
      const terminar = (ok) => { if (!resolvido) { resolvido = true; resolve(ok); } };
      let sock;
      try { sock = new WsClient(url); } catch (e) { terminar(false); return; }
      eulerWs = sock;
      eulerTimer = setTimeout(() => {
        if (!entrou) { log('Rota Euler nao confirmou a sala em 20s.'); terminar(false); }
      }, 20000);
      sock.on('message', (raw) => {
        let frame;
        try { frame = JSON.parse(raw.toString()); } catch (e) { return; }
        const mensagens = Array.isArray(frame.messages) ? frame.messages
          : (frame.type ? [frame] : []);
        for (const m of mensagens) {
          const tipo = m.type || m.event || '';
          const dados = m.data || m.payload || m;
          if (tipo === 'roomInfo' || tipo === 'workerInfo') {
            const sala = dados.roomInfo || dados.room || dados;
            const roomId = sala.roomId || sala.id || '';
            const statusSala = sala.status;
            if (tipo === 'roomInfo' && (statusSala === 4 || sala.isLive === false)) {
              log(`Rota Euler: @${username} nao esta ao vivo.`);
              terminar(false);
              try { sock.close(); } catch (e) {}
              return;
            }
            if (!entrou) { entrou = true; marcarAoVivo(username, roomId, 'Euler'); terminar(true); }
            continue;
          }
          if (!entrou && /^Webcast/.test(tipo)) {
            entrou = true; marcarAoVivo(username, '', 'Euler'); terminar(true);
          }
          tratarMensagemEuler(tipo, dados);
        }
      });
      sock.on('error', (err) => {
        log('Rota Euler erro: ' + (err && err.message ? err.message : err));
        if (!entrou) terminar(false);
      });
      sock.on('close', (codigo) => {
        if (eulerWs === sock) eulerWs = null;
        if (closed) return;
        if (!entrou) { log(`Rota Euler fechou antes de entrar (codigo ${codigo}).`); terminar(false); return; }
        aoVivo = false;
        const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
        send(ws, { type: 'status', status: 'erro', proximaTentativaSeg: esperaSeg, comentariosLidos,
          message: `A conexão com a live caiu. Reconectando em ${esperaSeg}s... ` +
            `(comentários lidos até aqui: ${comentariosLidos})` });
        scheduleReconnect(username);
      });
    });
  }

  async function conectarNaSala(username, roomId) {
    stopLive();
    send(ws, { type: 'status', status: 'entrando', message: `✅ Live de @${username} encontrada! Entrando na sala...` });
    log(`Live de @${username} encontrada. Entrando na sala...`);

    const opcoes = {
      processInitialData: false,
      // A detecção direta já confirmou a live e a sala; buscar room info de
      // novo só gastaria requisição e aumentaria a chance de bloqueio.
      fetchRoomInfoOnConnect: false,
      enableExtendedGiftInfo: false,
    };
    // Chave deste cliente (ou a do ambiente como reserva). Nunca a chave
    // que outro cliente mandou antes: chave errada guardada não pode
    // envenenar a próxima conexão.
    const chaveCliente = opcoesConexao.signApiKey || CHAVE_ASSINATURA_ENV;
    aplicarChaveAssinatura(chaveCliente);
    if (chaveCliente) opcoes.apiKey = chaveCliente;
    if (opcoesConexao.sessionId && opcoesConexao.ttTargetIdc) {
      // Cookie da própria conta dele (opcional): ajuda quando o TikTok
      // desconfia do IP do servidor. Nunca é registrado no log.
      opcoes.session = {
        cookie: {
          type: 'cookie',
          value: { sessionId: opcoesConexao.sessionId, ttTargetIdc: opcoesConexao.ttTargetIdc },
        },
      };
      opcoes.authenticateWs = true;
    }
    live = new TikTokLiveConnection(username, opcoes);

    live.on(WebcastEvent.CHAT, (d) => {
      // Mesmo caminho da rota Euler: deduplicação e contador únicos, para
      // o mesmo comentário nunca ser respondido duas vezes.
      tratarEventoLive({
        type: 'comment',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
        eventId: String(d.msgId || (d.common && d.common.msgId) || ''),
        text: d.comment || '',
      });
    });

    live.on(WebcastEvent.GIFT, (d) => {
      const evento = {
        type: 'gift',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
        giftName: d.giftDetails?.giftName || d.giftName || 'presente',
        count: d.repeatCount || 1,
        diamonds: d.giftDetails?.diamondCount || 0,
      };
      send(ws, evento);
      // Agradece uma vez por presente: em sequência (streak), só no fim.
      if (d.repeatEnd === false) { ultimaAtividade = Date.now(); return; }
      reagir(evento, true); // presente tem prioridade na fila
    });

    live.on(WebcastEvent.LIKE, (d) => {
      const evento = {
        type: 'like',
        user: d.user?.uniqueId || '',
        count: d.likeCount || 1,
        total: d.totalLikeCount || 0,
      };
      send(ws, evento);
      ultimaAtividade = Date.now();
      likesDesdeUltimaFala += evento.count;
      if (likesDesdeUltimaFala >= 50 && Date.now() - ultimaFalaCurtida >= COOLDOWN_CURTIDA_MS) {
        likesDesdeUltimaFala = 0;
        ultimaFalaCurtida = Date.now();
        reagir(evento, false);
      }
    });

    live.on(WebcastEvent.MEMBER, (d) => {
      tratarEventoLive({
        type: 'join',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
      });
    });

    live.on(WebcastEvent.ROOM_USER, (d) => {
      tratarEventoLive({ type: 'viewers', count: d.viewerCount || d.totalUser || d.total || 0 });
    });

    live.on(ControlEvent.DISCONNECTED, () => {
      if (closed) return;
      aoVivo = false;
      log(`A conexão com a live de @${username} caiu.`);
      const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
      send(ws, {
        type: 'status',
        status: 'erro',
        proximaTentativaSeg: esperaSeg,
        message: `A conexão com a live de @${username} caiu. Reconectando em ${esperaSeg}s...`,
      });
      scheduleReconnect(username);
    });

    try {
      // Tempo limite na detecção: se o TikTok não responder em 25s,
      // avisa o jogo e tenta de novo, em vez de ficar pendurado sem status.
      const state = await Promise.race([
        live.connect(roomId || undefined),
        new Promise((_, reject) => setTimeout(
          () => reject(new Error('timeout: o TikTok demorou demais para responder')), 25000)),
      ]);
      attempts = 0;
      bloqueiosSeguidos = 0;
      aoVivo = true;
      ultimaAtividade = Date.now();
      log(`Conectado na live de @${username}! Sala ${state.roomId || ''}`);
      send(ws, {
        type: 'status',
        status: 'ao_vivo',
        message: `Conectado na live de @${username}. O Mano Léo já está ouvindo!`,
        roomId: state.roomId || null,
      });
      CHECKLIST_DIRETRIZES.forEach((linha) => log(linha));
      enfileirarFala(falaAbertura(), '', true);
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      log(`Não conectou em @${username}: ${msg}`);

      const msgMin = msg.toLowerCase();
      const chaveInvalida = msgMin.includes('api key is invalid') || msgMin.includes('invalid api key');
      const semChave = msgMin.includes('anonymous access is not available');
      const ehBloqueio = /sign|signature|api key|rate limit|too many|business plan|blocked|403|429|captcha|cloudflare/i.test(msg) ||
        /SignatureRateLimit|SignAPI|PremiumFeature/i.test(String(err && err.name || ''));
      if (chaveInvalida) {
        // Chave errada não se resolve esperando: para de tentar e diz o conserto.
        estadoChaveAtual = 'invalida';
        send(ws, { type: 'status', status: 'erro', acao: 'corrigir_chave', message: MSG_CHAVE_INVALIDA });
        return;
      }
      if (ehBloqueio) bloqueiosSeguidos += 1; else bloqueiosSeguidos = 0;
      let esperaMs = esperaProximaTentativa();
      if (err && err.retryAfter) esperaMs = Math.max(esperaMs, Math.min(err.retryAfter, 3600000));
      const esperaSeg = Math.round(esperaMs / 1000);
      if (/not.*live|offline|isn't live|isn't online|not online|no.*room|user.*not.*found/i.test(msg)) {
        send(ws, {
          type: 'status', status: 'nao_encontrado', proximaTentativaSeg: esperaSeg,
          message: `@${username} não está ao vivo agora. Continuo procurando a cada ${esperaSeg}s.`,
        });
      } else if (semChave) {
        // Sem chave, tentar de minuto em minuto só queima a cota anônima.
        esperaMs = Math.max(esperaMs, 300000);
        send(ws, {
          type: 'status', status: 'erro', acao: 'colocar_chave', proximaTentativaSeg: Math.round(esperaMs / 1000),
          message: '🔑 Falta sua chave gratuita do Euler Stream para entrar na live. ' +
            'Crie em eulerstream.com (sem cartão), copie em Dashboard → API Keys e cole no aplicativo.',
        });
      } else if (ehBloqueio) {
        send(ws, {
          type: 'status', status: 'erro', proximaTentativaSeg: esperaSeg,
          message: `⏳ O serviço de entrada na live pediu uma pausa (limite temporário). ` +
            `Tentando de novo em ${esperaSeg}s, sem você fazer nada.`,
        });
      } else if (/timeout/i.test(msg)) {
        send(ws, {
          type: 'status', status: 'erro', proximaTentativaSeg: esperaSeg,
          message: `O TikTok demorou para responder. Tentando de novo em ${esperaSeg}s...`,
        });
      } else {
        send(ws, {
          type: 'status', status: 'erro', proximaTentativaSeg: esperaSeg,
          message: `Não consegui entrar na live agora. Tentando de novo em ${esperaSeg}s...`,
        });
      }
      scheduleReconnect(username, esperaMs);
    }
  }

  // Espera entre verificações: ~30s quando a live só está fechada (a
  // detecção direta não gasta assinatura) e 1 a 5 minutos quando o TikTok
  // ou o serviço de assinatura barrar — martelar só prolonga o bloqueio.
  // A variação aleatória (jitter) evita padrão robótico de requisições.
  function esperaProximaTentativa() {
    const jitter = Math.floor(Math.random() * 5000);
    if (bloqueiosSeguidos > 0) {
      return Math.min(300000, 60000 * Math.pow(2, Math.min(bloqueiosSeguidos - 1, 2))) + jitter;
    }
    return VERIFICACAO_LIVE_MS + jitter;
  }

  function scheduleReconnect(username, esperaMs) {
    if (closed) return;
    const wait = esperaMs || esperaProximaTentativa();
    log(`Nova tentativa em ${Math.round(wait / 1000)}s para @${username}.`);
    reconnectTimer = setTimeout(() => connectLive(username), wait);
  }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    if (msg.type === 'connect') {
      const username = validUsername(msg.username);
      if (!username) {
        send(ws, { type: 'status', status: 'erro', message: 'Digite um @ válido (letras, números, ponto e underline).' });
        return;
      }
      attempts = 0;
      bloqueiosSeguidos = 0;
      // Chave gratuita própria e cookie opcional vêm do aplicativo e ficam
      // só na memória do servidor (nunca no log, nunca em arquivo).
      const chaveRecebida = limparChave(msg.signApiKey);
      if (chaveRecebida) {
        aplicarChaveAssinatura(chaveRecebida);
        // Valida ANTES de procurar a live: chave errada avisa na hora, com o
        // conserto, em vez de barrar na entrada com mensagem confusa.
        validarChave(chaveRecebida).then((estado) => {
          estadoChaveAtual = estado;
          if (closed) return;
          if (estado === 'invalida') {
            send(ws, { type: 'status', status: 'erro', acao: 'corrigir_chave', message: MSG_CHAVE_INVALIDA });
            return;
          }
          log(estado === 'valida'
            ? 'Chave do Euler Stream conferida: válida.'
            : 'Não consegui conferir a chave agora; seguindo para a live mesmo assim.');
          connectLive(username);
        });
        opcoesConexao = {
          signApiKey: chaveRecebida,
          sessionId: typeof msg.sessionId === 'string' ? msg.sessionId.trim().slice(0, 300) : '',
          ttTargetIdc: typeof msg.ttTargetIdc === 'string' ? msg.ttTargetIdc.trim().slice(0, 60) : '',
        };
        return;
      }
      opcoesConexao = {
        signApiKey: '',
        sessionId: typeof msg.sessionId === 'string' ? msg.sessionId.trim().slice(0, 300) : '',
        ttTargetIdc: typeof msg.ttTargetIdc === 'string' ? msg.ttTargetIdc.trim().slice(0, 60) : '',
      };
      connectLive(username);
    } else if (msg.type === 'validar_chave') {
      const chave = limparChave(msg.signApiKey);
      if (!chave) {
        send(ws, { type: 'chave_resultado', estado: 'sem_chave',
          message: 'Nenhuma chave colada ainda.' });
        return;
      }
      aplicarChaveAssinatura(chave);
      validarChave(chave).then((estado) => {
        estadoChaveAtual = estado;
        if (closed) return;
        send(ws, {
          type: 'chave_resultado', estado,
          message: estado === 'valida' ? '✅ Chave válida! Pode conectar na live.'
            : estado === 'invalida' ? MSG_CHAVE_INVALIDA
            : '⚠️ Não consegui conferir a chave agora (rede). Tente de novo em instantes.',
        });
      });
    } else if (msg.type === 'disconnect') {
      stopLive();
      send(ws, { type: 'status', status: 'desconectado', message: 'Desconectado da live.' });
      log('O jogo pediu para desconectar da live.');
    } else if (msg.type === 'simulate_comment') {
      // Teste sem live (simulação rotulada no jogo/página de teste).
      const evento = {
        type: 'comment',
        user: String(msg.user || 'teste').slice(0, 30),
        nickname: String(msg.nickname || msg.user || 'teste').slice(0, 30),
        text: String(msg.text || 'oi').slice(0, 200),
        simulado: true,
      };
      tratarEventoLive(evento);
    } else if (msg.type === 'ouvir_exemplo') {
      // Teste da voz nova sem live: uma fala de exemplo do Mano Léo.
      enfileirarFala({
        texto: 'Salve, salve, família! Eu sou o Mano Léo, tá ligado? ' +
          'Chega mais, comenta aí de qual cidade vocês estão assistindo, ' +
          'que a resenha aqui tá boa demais, na moral!',
        motivo: 'exemplo',
      }, '', true);
    } else if (msg.type === 'simulate_join') {
      // Teste: simula entrada(s) na live para ouvir as boas-vindas.
      const lista = Array.isArray(msg.users) && msg.users.length ? msg.users
        : [{ user: msg.user || 'visitante_teste', nickname: msg.nickname || msg.user || 'visitante_teste' }];
      for (const u of lista.slice(0, 10)) {
        tratarEventoLive({ type: 'join', user: String(u.user || ''), nickname: String(u.nickname || u.user || '') });
      }
    } else if (msg.type === 'simulate_gift') {
      const evento = {
        type: 'gift',
        user: String(msg.user || 'teste').slice(0, 30),
        nickname: String(msg.nickname || msg.user || 'teste').slice(0, 30),
        giftName: String(msg.giftName || 'Rosa').slice(0, 40),
        count: Math.max(1, Math.min(99, Number(msg.count) || 1)),
        diamonds: 0,
        simulado: true,
      };
      send(ws, evento);
      reagir(evento, true);
    }
  });

  ws.on('close', () => {
    closed = true;
    clearInterval(chamadaTimer);
    clearInterval(vigiaChatTimer);
        stopLive();
    log('Um jogo desconectou do servidor.');
  });

  ws.on('error', () => {
    closed = true;
    clearInterval(chamadaTimer);
    clearInterval(vigiaChatTimer);
        stopLive();
  });
});

server.listen(PORT, () => {
  log(`Servidor do Mano Léo ligado na porta ${PORT}.`);
  log(`Página de teste: http://localhost:${PORT}`);
  CHECKLIST_DIRETRIZES.forEach((linha) => log(linha));
});
