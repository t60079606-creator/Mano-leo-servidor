// Mano Léo — servidor do jogo interativo de live no TikTok
// Escuta a live pelo @, gera as falas do Mano Léo e manda para o jogo (WebSocket).
//
// Como ligar:  npm install  (uma vez)  depois  npm start
// Porta: variável de ambiente PORT (padrão 3000)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { TikTokLiveConnection, WebcastEvent, ControlEvent } = require('tiktok-live-connector');
const { gerarResposta, falaAbertura, temConteudoBloqueado, IDIOMA } = require('./brain');
const { gerarAudio, VOZ } = require('./tts');

const PORT = process.env.PORT || 3000;
const MAX_CLIENTS = 20;           // limite de jogos conectados ao mesmo tempo
const MAX_USERNAME_LEN = 30;
// Limites anti-automação mecânica (diretrizes de LIVE do TikTok): a live é
// do criador presente e interagindo; o Mano Léo entra na conversa sem
// falar sem parar, sem responder a tudo e sem repetir chamada em loop.
const MAX_FILA_FALAS = 3;           // falas esperando; excesso é descartado
const INTERVALO_MIN_FALA_MS = 4000; // respiro mínimo entre uma fala e outra
const LIVE_PARADA_MS = 180000;      // 3 min sem atividade para pensar em chamada
const INTERVALO_MIN_CHAMADA_MS = 240000; // no mínimo 4 min entre chamadas
const MAX_RESPOSTAS_COMENTARIO_MIN = 6;  // teto de respostas a comentários/min
const INTERVALO_MIN_COMENTARIO_MS = 8000; // respiro entre respostas a comentários
const COOLDOWN_CURTIDA_MS = 120000; // agradecer curtidas no máximo a cada 2 min
const COOLDOWN_ENTRADA_MS = 120000; // boas-vindas no máximo a cada 2 min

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
    res.end(JSON.stringify({ ok: true, servico: 'mano-leo', clientes: wss.clients.size, voz: VOZ }));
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
  send(ws, { type: 'status', status: 'conectado_servidor', message: 'Conectado no servidor do Mano Léo.' });
  let live = null;
  let reconnectTimer = null;
  let attempts = 0;
  let closed = false;
  let aoVivo = false;
  let ultimaAtividade = Date.now();
  let likesDesdeUltimaFala = 0;
  let entradasDesdeUltimaFala = 0;
  let ultimaChamada = 0;
  let ultimaRespostaComentario = 0;
  let respostasComentario = []; // horários das respostas a comentários (amostragem)
  let ultimaFalaCurtida = 0;
  let ultimaFalaEntrada = 0;

  // ----- Fila de falas: uma de cada vez, sem atropelar -----
  const filaFalas = [];
  let falando = false;
  let falaTimer = null;

  function enfileirarFala(fala, user, prioridade) {
    if (!fala || !fala.texto) return;
    const item = { texto: fala.texto, motivo: fala.motivo, user: user || '' };
    if (prioridade) filaFalas.unshift(item);
    else filaFalas.push(item);
    while (filaFalas.length > MAX_FILA_FALAS) filaFalas.pop(); // descarta o excesso
    processarFila();
  }

  async function processarFila() {
    if (falando || filaFalas.length === 0 || closed) return;
    const item = filaFalas.shift();
    falando = true;
    // Voz neural brasileira gerada no servidor (MP3). Se o serviço de voz
    // falhar, a fala vai só com texto e o jogo usa legenda/voz reserva.
    const audio = await gerarAudio(item.texto);
    if (closed) { falando = false; return; }
    const evento = {
      type: 'fala', texto: item.texto, motivo: item.motivo, user: item.user, idioma: IDIOMA,
    };
    if (audio) {
      evento.audioBase64 = audio.audioBase64;
      evento.audioMime = audio.audioMime;
      evento.duracaoMs = audio.duracaoMs;
      evento.voz = audio.voz;
    }
    send(ws, evento);
    log(`Mano Léo falou (${item.motivo}${audio ? ', com voz neural' : ', só texto'}): ${item.texto}`);
    // Duração real do áudio (ou estimativa pelo texto) mais um respiro
    // mínimo para não parecer automação falando sem parar.
    const duracaoFala = audio ? audio.duracaoMs
      : Math.min(8000, Math.max(2000, item.texto.length * 70));
    falaTimer = setTimeout(() => { falando = false; processarFila(); },
      duracaoFala + INTERVALO_MIN_FALA_MS);
  }

  function reagir(evento, prioridade) {
    ultimaAtividade = Date.now();
    if (evento.type === 'comment') {
      // Amostragem: em live movimentada, não responde a todo comentário.
      const agora = Date.now();
      respostasComentario = respostasComentario.filter((t) => agora - t < 60000);
      if (agora - ultimaRespostaComentario < INTERVALO_MIN_COMENTARIO_MS) return;
      if (respostasComentario.length >= MAX_RESPOSTAS_COMENTARIO_MIN) return;
      if (filaFalas.length >= MAX_FILA_FALAS) return;
      const fala = gerarResposta(evento);
      if (!fala) return;
      ultimaRespostaComentario = agora;
      respostasComentario.push(agora);
      enfileirarFala(fala, evento.user, prioridade);
      return;
    }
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
        filaFalas.length === 0 && !falando) {
      ultimaChamada = agora;
      reagir({ type: 'chamada' }, false);
    }
  }, 30000);

  function stopLive() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    aoVivo = false;
    if (live) {
      try { live.disconnect(); } catch (e) { /* já desconectado */ }
      live = null;
    }
  }

  async function connectLive(username) {
    stopLive();
    attempts += 1;
    send(ws, { type: 'status', status: 'procurando', message: `Procurando a live de @${username}...` });
    log(`Procurando a live de @${username} (tentativa ${attempts})...`);

    live = new TikTokLiveConnection(username, {
      processInitialData: false,
      fetchRoomInfoOnConnect: true,
      enableExtendedGiftInfo: false,
    });

    live.on(WebcastEvent.CHAT, (d) => {
      const evento = {
        type: 'comment',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
        text: d.comment || '',
      };
      // Comentário bloqueado (ofensa, ódio, sexual, link, dado pessoal,
      // spam) não é repassado ao jogo para não aparecer/ser lido na live;
      // o cérebro só pode responder com pedido genérico de respeito.
      if (!temConteudoBloqueado(evento.text)) send(ws, evento);
      reagir(evento, false);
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
      const evento = {
        type: 'join',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
      };
      send(ws, evento);
      ultimaAtividade = Date.now();
      entradasDesdeUltimaFala += 1;
      if (entradasDesdeUltimaFala >= 5 && Date.now() - ultimaFalaEntrada >= COOLDOWN_ENTRADA_MS) {
        entradasDesdeUltimaFala = 0;
        ultimaFalaEntrada = Date.now();
        reagir(evento, false);
      }
    });

    live.on(WebcastEvent.ROOM_USER, (d) => {
      send(ws, { type: 'viewers', count: d.viewerCount || 0 });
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
        live.connect(),
        new Promise((_, reject) => setTimeout(
          () => reject(new Error('timeout: o TikTok demorou demais para responder')), 25000)),
      ]);
      attempts = 0;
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

      const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
      if (/not.*live|offline|isn't live|isn't online|not online|no.*room|user.*not.*found/i.test(msg)) {
        send(ws, {
          type: 'status',
          status: 'nao_encontrado',
          proximaTentativaSeg: esperaSeg,
          message: `@${username} não está ao vivo agora (ou o @ não existe). Procurando de novo em ${esperaSeg}s...`,
        });
      } else if (/sign|signature|api key|rate limit|blocked|403|captcha/i.test(msg)) {
        send(ws, {
          type: 'status',
          status: 'erro',
          proximaTentativaSeg: esperaSeg,
          message: `O TikTok barrou a leitura da live agora (limite temporário do servidor). Tentando de novo em ${esperaSeg}s...`,
        });
      } else if (/timeout/i.test(msg)) {
        send(ws, {
          type: 'status',
          status: 'erro',
          proximaTentativaSeg: esperaSeg,
          message: `O TikTok demorou demais para responder sobre @${username}. Tentando de novo em ${esperaSeg}s...`,
        });
      } else {
        send(ws, {
          type: 'status',
          status: 'erro',
          proximaTentativaSeg: esperaSeg,
          message: `Não consegui reconhecer a live de @${username} agora. Tentando de novo em ${esperaSeg}s...`,
        });
      }
      scheduleReconnect(username);
    }
  }

  // Espera entre tentativas de reconhecer a live: 5s, 10s, 20s, depois 30s.
  // Teto menor que antes para reconhecer a live logo que ela abrir.
  function esperaProximaTentativa() {
    return Math.min(30000, 5000 * Math.pow(2, Math.min(Math.max(attempts - 1, 0), 3)));
  }

  function scheduleReconnect(username) {
    if (closed) return;
    const wait = esperaProximaTentativa();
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
      connectLive(username);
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
      if (!temConteudoBloqueado(evento.text)) send(ws, evento);
      reagir(evento, false);
    } else if (msg.type === 'ouvir_exemplo') {
      // Teste da voz nova sem live: uma fala de exemplo do Mano Léo.
      enfileirarFala({
        texto: 'Salve, salve, família! Eu sou o Mano Léo, tá ligado? ' +
          'Chega mais, comenta aí de qual cidade vocês estão assistindo, ' +
          'que a resenha aqui tá boa demais, na moral!',
        motivo: 'exemplo',
      }, '', true);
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
    if (falaTimer) clearTimeout(falaTimer);
    stopLive();
    log('Um jogo desconectou do servidor.');
  });

  ws.on('error', () => {
    closed = true;
    clearInterval(chamadaTimer);
    if (falaTimer) clearTimeout(falaTimer);
    stopLive();
  });
});

server.listen(PORT, () => {
  log(`Servidor do Mano Léo ligado na porta ${PORT}.`);
  log(`Página de teste: http://localhost:${PORT}`);
  CHECKLIST_DIRETRIZES.forEach((linha) => log(linha));
});
