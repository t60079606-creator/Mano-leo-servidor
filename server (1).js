// Mano Léo — servidor do jogo interativo de live no TikTok (v1.7, ARQUIVO ÚNICO)
// Escuta a live pelo @, gera as falas do Mano Léo e manda para o jogo (WebSocket).
// Cérebro e voz estão embutidos neste arquivo: para atualizar, substitua SÓ
// este server.js no GitHub. Não existem mais brain.js/tts.js separados, então
// nunca mais fica versão mista (server novo com cérebro/voz velhos).
//
// Como ligar:  npm install  (uma vez)  depois  npm start
// Porta: variável de ambiente PORT (padrão 3000)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket: WsClient } = require('ws');
const { TikTokLiveConnection, WebcastEvent, ControlEvent, SignConfig } = require('tiktok-live-connector');
// ===== Cérebro do Mano Léo (embutido; antes era brain.js) =====
const { gerarResposta, falaAbertura, temConteudoBloqueado, IDIOMA } = (() => {
// Cérebro do Mano Léo — respostas locais por regras/modelos variados.
// Configurado seguindo as diretrizes de LIVE do TikTok (Comunidade +
// Monetização da LIVE):
//  - Nunca pede presente, curtida ou seguidor; nunca promete troca
//    ("segue de volta", sorteio, prêmio) nem pressiona emocionalmente.
//    Agradecer presente é permitido e acontece uma vez por presente.
//  - Chamadas com a live parada são só convite para conversar/comentar,
//    variadas e espaçadas pelo servidor (nunca em loop mecânico).
//  - Nunca repete comentário com palavrão, ódio, conteúdo sexual, link,
//    telefone/dado pessoal ou spam: ignora ou pede respeito de forma
//    genérica, sem citar o conteúdo.
//  - A fala de abertura identifica o Mano Léo como personagem de IA.
// Sem chave de IA paga. Para ligar uma IA de verdade depois, troque a função
// gerarResposta() por uma chamada à API escolhida, mantendo o mesmo retorno:
// { texto, motivo } ou null quando não for para falar — e mantendo o filtro
// temConteudoBloqueado() antes de qualquer fala.

const PALAVRAS_OFENSIVAS = [
  'fdp', 'puta', 'puto', 'caralho', 'porra', 'merda', 'bosta', 'cuzao', 'cuzão',
  'viado', 'bicha', 'arrombado', 'desgracado', 'desgraçado', 'idiota', 'imbecil',
  'retardado', 'otario', 'otário', 'babaca', 'corno', 'vagabundo', 'vagabunda',
  'piranha', 'safado', 'safada', 'lixo', 'nojento', 'nojenta', 'maldito', 'maldita',
  'escroto', 'escrota', 'canalha', 'verme', 'burro', 'burra', 'anta', 'trouxa',
  'pau no cu', 'filho da puta', 'vai se fuder', 'vai se ferrar', 'cala a boca'
];

// Ódio / discriminação: nunca repetir, nem em tom de brincadeira.
const TERMOS_ODIO = [
  'macaco', 'macaca', 'crioulo', 'crioula', 'preto fedido', 'negro fedido',
  'volta pra africa', 'volta pra áfrica', 'morte aos', 'mata esse', 'matar esse',
  'nazista', 'hitler', 'ku klux', 'kkk clan', 'odeio gay', 'odeio viado',
  'mulher nao presta', 'mulher não presta', 'lugar de mulher'
];

// Conteúdo sexual: nunca repetir nem responder no tema.
const TERMOS_SEXUAIS = [
  'sexo', 'nude', 'nudes', 'pelada', 'pelado', 'tesao', 'tesão', 'gozar',
  'punheta', 'masturb', 'buceta', 'xereca', 'rola', 'pinto', 'piroca',
  'chupa', 'mama', 'foder', 'fodendo', 'transar', 'onlyfans', 'porno', 'pornô'
];

function normalizar(texto) {
  return String(texto || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function contemTermo(textoNormalizado, lista) {
  const t = ' ' + textoNormalizado.replace(/[^a-z0-9 ]/g, ' ') + ' ';
  return lista.some((p) => t.includes(' ' + normalizar(p) + ' ') || t.includes(' ' + normalizar(p)));
}

function temOfensa(texto) {
  return contemTermo(normalizar(texto), PALAVRAS_OFENSIVAS);
}

function temLink(texto) {
  const t = String(texto || '').toLowerCase();
  return /https?:\/\/|www\.|\.(com|net|org|io|gg|me|br)\b|bit\.ly|t\.me\/|wa\.me|link na bio|entra no link/.test(t);
}

function temDadoPessoal(texto) {
  const t = String(texto || '');
  const digitos = t.replace(/\D/g, '');
  // Telefone/WhatsApp/CPF/pix: sequência longa de dígitos (com ou sem separadores).
  if (/\d[\d\s().-]{7,}\d/.test(t) && digitos.length >= 9) return true;
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(t)) return true; // e-mail
  if (/\b(cpf|pix|whatsapp|zap|telefone|meu numero|meu número)\b/i.test(normalizar(t)) && digitos.length >= 4) return true;
  return false;
}

function temSpam(texto) {
  const t = String(texto || '').trim();
  if (!t) return true;
  if (/(.)\1{7,}/.test(t)) return true;                    // aaaaaaaa
  const palavras = normalizar(t).split(/\s+/).filter(Boolean);
  if (palavras.length >= 4) {
    const unicas = new Set(palavras);
    if (unicas.size <= Math.max(1, palavras.length / 3)) return true; // repetição
  }
  // Troca de engajamento / promessa enganosa: não repetir nem incentivar.
  if (/segue de volta|sigodevolta|troca de segue|segue que sigo|sorteio|ganhe dinheiro|dinheiro facil|dinheiro fácil|aposta|bet\b/.test(normalizar(t))) return true;
  return false;
}

// Retorna o motivo do bloqueio ou null se o comentário estiver limpo.
function temConteudoBloqueado(texto) {
  const t = normalizar(texto);
  if (contemTermo(t, TERMOS_ODIO)) return 'odio';
  if (contemTermo(t, TERMOS_SEXUAIS)) return 'sexual';
  if (temOfensa(texto)) return 'ofensa';
  if (temLink(texto)) return 'link';
  if (temDadoPessoal(texto)) return 'dado_pessoal';
  if (temSpam(texto)) return 'spam';
  return null;
}

function limparNome(nome) {
  const limpo = String(nome || '').replace(/^@/, '').trim().slice(0, 30);
  if (!limpo || temConteudoBloqueado(limpo)) return 'meu parceiro';
  return limpo;
}

// Escolhe sem repetir frase recente: guarda as últimas escolhas de cada
// categoria (e das respostas a comentários em geral) para ele nunca ficar
// repetindo a mesma resposta — reclamação direta do João na live.
const escolhasRecentes = {};   // categoria -> [índices recentes]
const frasesRecentes = [];     // textos finais recentes (todas as categorias)
function escolher(categoria, lista, nome, presente) {
  const recentes = escolhasRecentes[categoria] || [];
  let candidatos = lista.map((_, i) => i)
    .filter((i) => !recentes.includes(i))
    .filter((i) => !frasesRecentes.includes(preencher(lista[i], nome || '', presente)));
  if (candidatos.length === 0) {
    candidatos = lista.map((_, i) => i).filter((i) => i !== recentes[recentes.length - 1]);
    if (candidatos.length === 0) candidatos = [0];
  }
  const i = candidatos[Math.floor(Math.random() * candidatos.length)];
  recentes.push(i);
  while (recentes.length > Math.min(6, lista.length - 1)) recentes.shift();
  escolhasRecentes[categoria] = recentes;
  return lista[i];
}
function registrarFrase(texto) {
  frasesRecentes.push(texto);
  while (frasesRecentes.length > 12) frasesRecentes.shift();
}

// Todas as falas em português brasileiro coloquial de malandro:
// "você", "tá", "pra", "tamo junto", gíria leve brasileira.
// Nada de português de Portugal (nada de "tu", "estás", "fixe", "ecrã").
const FALAS = {
  saudacao: [
    'E aí, {nome}! Chegou chegando, hein? Cola mais que a resenha tá boa!',
    'Salve, salve, {nome}! Que bom te ver por aqui, meu parceiro. Como é que tá seu dia?',
    'Fala comigo, {nome}! Aqui é o Mano Léo, direto da quebrada pra sua tela, tá ligado?',
    'Opa, {nome} na área! Conta aí, você tá assistindo de onde?',
    'E aí, {nome}! Chegou na hora boa, a resenha tá pegando!',
    'Salve, {nome}! Senta aí e conta como tá seu dia!'
  ],
  pergunta: [
    'Boa pergunta, {nome}! Pra mim o segredo é confiar no processo e seguir firme, sem desanimar.',
    '{nome}, pergunta boa merece resenha boa. E aí, chat, o que vocês acham?',
    'Aí você me pegou, {nome}! Mas malandro que é malandro desenrola junto com a galera.',
    'Pergunta de responsa, {nome}! Conta mais aí que a gente troca essa ideia aqui.'
  ],
  risada: [
    'Kkkk, {nome}, você é resenha demais, na moral!',
    'Aí sim, {nome}! Tô rindo junto com você aqui, meu parceiro!',
    '{nome}, se eu rir mais um pouco eu caio da cadeira! Essa foi boa demais!'
  ],
  elogio: [
    'Valeu demais, {nome}! Você é dos meus, de verdade mesmo!',
    '{nome}, assim você deixa o Mano Léo todo bobo, pô! Valeu pelo carinho!',
    'É isso aí, {nome}! Obrigado pela moral, de coração, tamo junto!'
  ],
  flamengo: [
    'Mengão é Mengão, né, {nome}? Aqui a torcida é forte, tá ligado?',
    '{nome} falou de Flamengo, o Mano Léo já fica de pé! É o Mais Querido, pô!',
    'Vermelho e preto no coração, {nome}! Bora, Mengão!'
  ],
  generico: [
    'Fala, {nome}! Te ouvi, meu parceiro. Bom demais ver você comentando!',
    '{nome}, seu comentário chegou aqui, hein? Tamo junto na resenha!',
    'Aí, {nome}! Curti sua participação. E aí, como é que tá por aí?',
    'Salve, {nome}! O Mano Léo tá de olho no chat, tá ligado?',
    '{nome}, valeu por tá aqui trocando ideia com a gente!',
    'Boa, {nome}! Comentário assim anima a live, continua!',
    '{nome}, fala mais aí que o Mano Léo tá ouvindo!',
    'Aí sim, {nome}! É assim que a resenha anda!',
    '{nome}, você sempre chega com comentário bom, hein?'
  ],
  // Agradecimento de presente: uma vez por presente, sem pedir mais nada.
  presente: [
    'Ô, {nome}! Mandou um {presente}? Valeu demais pelo carinho, meu parceiro!',
    '{nome}, esse {presente} aí fez meu dia, na moral! Valeu!',
    'Aí sim, {nome}! {presente} recebido aqui. Obrigado de coração, tamo junto!',
    'Respeita o {nome}, que mandou {presente} pra live! Valeu demais!'
  ],
  // Agradecimento pelas curtidas, sem pedir curtida.
  curtida: [
    'Tô vendo o carinho de vocês só subindo! Valeu, família!',
    'Valeu pelo carinho, meu povo! Vocês são brabo demais!',
    'Essa live tá pegando fogo de tanta gente boa! Valeu, galera!'
  ],
  entrada: [
    'Chegou gente nova! Cola aí, {nome}, a casa é sua!',
    'Opa, {nome} entrou na live! Chega mais pra resenha!',
    'Salve, {nome}! Senta aí que a conversa tá boa!',
    'E aí, {nome}, seja bem-vindo! Que bom que você colou com a gente!'
  ],
  // Boas-vindas em grupo: {nomes} ja vem montado ("fulano e ciclano").
  entrada_grupo: [
    'Salve, {nomes}! Sejam bem-vindos, a casa é de vocês!',
    'Opa, chegou a galera: {nomes}! Chega mais pra resenha!',
    'E aí, {nomes}! Que bom ver vocês por aqui, senta aí que a conversa tá boa!'
  ],
  // Entrada sem nome no evento: saudacao generica curta, sem silencio total.
  entrada_generica: [
    'Chegou gente nova na live! Seja bem-vindo, cola aí pra resenha!',
    'Opa, mais um chegando! Chega mais, a casa é sua!',
    'Salve pra quem acabou de entrar! Senta aí que a conversa tá boa!'
  ],
  // Chamadas com a live parada: só convite para conversar. Sem pedido de
  // presente, curtida ou seguidor, sem pressão e sem promessa de troca.
  // O servidor espaça essas falas por minutos e nunca repete em loop.
  chamada: [
    'E aí, família, como é que tá o dia de vocês? Conta aí no chat!',
    'Quem tá aí, vocês tão assistindo de qual cidade?',
    'Bora trocar uma ideia, meu povo! Qual foi a boa do dia de vocês?',
    'Alô, alô! O Mano Léo quer ouvir vocês. Como é que vocês tão?',
    'Me conta aí: o que vocês mais curtem ver numa live?',
    'Fala comigo, família! Alguém tem uma história boa pra contar hoje?'
  ],
  // Respostas curtas (fila grande): todo comentário é respondido, só que
  // em frase rápida, para acompanhar o chat sem pular ninguém.
  curta_saudacao: [
    'Salve, {nome}! Chegou chegando!',
    'E aí, {nome}! Cola com a gente!',
    'Fala, {nome}! Bom te ver aqui!',
    'Opa, {nome} na área! Tamo junto!',
    'Salve salve, {nome}! Chega mais!',
    'E aí, {nome}, firmeza? Cola aí!',
    'Fala comigo, {nome}! Bem-vindo!',
    'Opa, {nome}! Que bom que chegou!',
    'Salve, {nome}! A casa é sua!',
    'E aí, {nome}! Bora pra resenha!'
  ],
  curta_pergunta: [
    'Boa, {nome}! Conta mais aí!',
    '{nome}, pergunta boa! E aí, chat?',
    'Aí você me pegou, {nome}! Desenrola aí!',
    'Boa pergunta, {nome}! Fala mais!',
    '{nome}, boa! Quero ouvir mais!',
    'Conta aí, {nome}, desenrola essa!',
    'Boa, {nome}! E você, acha o quê?'
  ],
  curta_risada: [
    'Kkkk, {nome}, você é resenha!',
    'Aí sim, {nome}! Tô rindo junto!',
    '{nome}, essa foi boa demais!',
    'Kkkk, {nome}, para que eu não aguento!',
    'Aí, {nome}, resenha pura!',
    '{nome}, você me quebra, pô!'
  ],
  curta_elogio: [
    'Valeu, {nome}! Você é dos meus!',
    'Obrigado, {nome}! Tamo junto!',
    '{nome}, valeu pela moral!',
    'Aí sim, {nome}! Obrigado!',
    '{nome}, você é brabo, valeu!',
    'Valeu demais, {nome}! De coração!'
  ],
  curta_flamengo: [
    'Mengão, {nome}! É o Mais Querido!',
    'Vermelho e preto, {nome}! Bora!',
    '{nome}, Flamengo é Flamengo, pô!',
    'Bora, Mengão! Fala, {nome}!',
    '{nome}, aqui é rubro-negro!',
    'É o Mengo, {nome}! Tamo junto!'
  ],
  curta_generico: [
    'Fala, {nome}! Te ouvi, tamo junto!',
    '{nome}, comentário recebido, valeu!',
    'Aí, {nome}! Curti, continua aí!',
    'Salve, {nome}! Tô de olho no chat!',
    '{nome}, valeu por comentar!',
    'Isso aí, {nome}! Fala mais aí!',
    'Boa, {nome}! Tamo junto na resenha!',
    '{nome}, chegou aqui, hein? Valeu!',
    'Fala, {nome}! Boa participação!',
    '{nome}, é isso aí, continua!',
    'Aí, {nome}! Comentário bom!',
    'Boa, {nome}! A resenha agradece!',
    '{nome}, te ouvi daqui, valeu!'
  ],
  ofensa: [
    'Ô, parceiro, segura a onda aí. Aqui é só resenha boa e respeito, fechou?',
    'Aqui a gente se respeita, tá ligado? Bora manter a live na paz!'
  ]
};

// Fala de abertura: identifica o Mano Léo como personagem de IA (rótulo de
// conteúdo gerado por IA) e convida o criador a conversar junto na live.
function falaAbertura() {
  return {
    texto: 'Salve, salve, família! Eu sou o Mano Léo, um personagem de inteligência artificial aqui da live, tá ligado? ' +
      'O criador tá junto com vocês na resenha, e eu entro na conversa respondendo o chat. Bora trocar uma ideia!',
    motivo: 'abertura'
  };
}

function preencher(modelo, nome, presente) {
  return modelo
    .replaceAll('{nome}', nome)
    .replaceAll('{presente}', presente || 'presente');
}

// Gera a fala do Mano Léo para um evento. Retorna { texto, motivo } ou null.
function gerarResposta(evento, opcoes) {
  const curta = !!(opcoes && opcoes.curta);
  const nome = limparNome(evento.nickname || evento.user);

  if (evento.type === 'gift') {
    const presenteBruto = String(evento.giftName || 'presente').slice(0, 40);
    const presente = temConteudoBloqueado(presenteBruto) ? 'presente' : presenteBruto;
    const qtd = evento.count > 1 ? ` ${evento.count} vezes` : '';
    return {
      texto: preencher(escolher('presente', FALAS.presente, nome, presente), nome, presente) + (qtd ? ` E ainda foi${qtd}!` : ''),
      motivo: 'presente'
    };
  }

  if (evento.type === 'like') {
    return { texto: escolher('curtida', FALAS.curtida, nome), motivo: 'curtida' };
  }

  if (evento.type === 'join') {
    const nomes = (Array.isArray(evento.nomes) ? evento.nomes : [])
      .map((n) => limparNome(n)).filter((n) => n && n !== 'meu parceiro');
    if (nomes.length >= 2) {
      let lista = nomes.slice(0, -1).join(', ') + ' e ' + nomes[nomes.length - 1];
      if (evento.extras) lista += ' e a galera que tá chegando';
      return { texto: escolher('entrada_grupo', FALAS.entrada_grupo, lista).replaceAll('{nomes}', lista), motivo: 'entrada' };
    }
    if (nomes.length === 1) {
      return { texto: preencher(escolher('entrada', FALAS.entrada, nomes[0]), nomes[0]), motivo: 'entrada' };
    }
    if (evento.nickname || evento.user) {
      return { texto: preencher(escolher('entrada', FALAS.entrada, nome), nome), motivo: 'entrada' };
    }
    return { texto: escolher('entrada_generica', FALAS.entrada_generica, nome), motivo: 'entrada' };
  }

  if (evento.type === 'chamada') {
    return { texto: escolher('chamada', FALAS.chamada, nome), motivo: 'chamada' };
  }

  if (evento.type === 'comment') {
    const textoOriginal = String(evento.text || '');
    const bloqueio = temConteudoBloqueado(textoOriginal);
    if (bloqueio) {
      // Nunca repete nem cita o conteúdo. Link, dado pessoal e spam são
      // ignorados em silêncio; ofensa/ódio/sexual ganham, de vez em quando,
      // um pedido genérico de respeito.
      if (bloqueio === 'link' || bloqueio === 'dado_pessoal' || bloqueio === 'spam') return null;
      if (Math.random() < 0.7) return null;
      return { texto: escolher('ofensa', FALAS.ofensa, nome), motivo: 'respeito' };
    }
    const t = normalizar(textoOriginal);
    let categoria = 'generico';
    if (/\b(oi|ola|salve|e ai|fala|boa noite|boa tarde|bom dia|cheguei)\b/.test(t)) categoria = 'saudacao';
    else if (/flamengo|mengao|mengo|rubro/.test(t)) categoria = 'flamengo';
    else if (/kkk|haha|rsrs|engracado|muito bom|ri muito/.test(t)) categoria = 'risada';
    else if (/lindo|bonito|top|brabo|melhor|amo|adoro|parabens|show|demais|fera/.test(t)) categoria = 'elogio';
    else if (textoOriginal.includes('?') || /^(como|quando|onde|quem|qual|por que|porque|quanto|voce|vc)\b/.test(t)) categoria = 'pergunta';
    const lista = curta && FALAS['curta_' + categoria] ? FALAS['curta_' + categoria] : FALAS[categoria];
    const texto = preencher(escolher((curta ? 'curta_' : '') + categoria, lista, nome), nome);
    registrarFrase(texto);
    return { texto, motivo: categoria };
  }

  return null;
}

const IDIOMA = 'pt-BR';

return { gerarResposta, falaAbertura, temOfensa, temConteudoBloqueado, limparNome, IDIOMA };
})();

// ===== Voz neural do Mano Léo (embutida; antes era tts.js) =====
const { gerarAudio, VOZ, TIMEOUT_VOZ_MS } = (() => {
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
// v1.7: limite TOTAL da geracao (setMetadata + stream). Se a voz pendurar,
// devolve null neste prazo e a fala vai so com texto; a fila nunca trava.
const TIMEOUT_MS = Math.min(30000, Math.max(500,
  Number(process.env.MANO_LEO_TTS_TIMEOUT_MS) || 12000));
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
    let tts = null;
    try {
      // Corrida com limite total: antes, um setMetadata() pendurado travava
      // a fila de falas para sempre (silencio total na live).
      const gerar = (async () => {
        if (process.env.MANO_LEO_TESTE_VOZ_TRAVADA === '1') {
          await new Promise(() => {}); // gancho de teste: voz pendurada
        }
        tts = criarTts();
        await tts.setMetadata(VOZ, FORMATO);
        const { audioStream } = tts.toStream(escaparXml(limpo), { rate: ritmo, pitch: TOM });
        return new Promise((resolve, reject) => {
          const pedacos = [];
          const timer = setTimeout(() => reject(new Error('tempo esgotado na voz')), TIMEOUT_MS);
          audioStream.on('data', (d) => pedacos.push(d));
          audioStream.on('error', (e) => { clearTimeout(timer); reject(e); });
          audioStream.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(pedacos)); });
        });
      })();
      gerar.catch(() => {}); // rejeicao tardia apos o timeout nao quebra nada
      let timerTotal = null;
      const buffer = await Promise.race([
        gerar,
        new Promise((_, reject) => {
          timerTotal = setTimeout(() => reject(new Error(
            'tempo esgotado na voz (limite total de ' + Math.round(TIMEOUT_MS / 1000) + 's)')), TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timerTotal));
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
      if (tts) { try { tts.close(); } catch (e) { /* ja fechado */ } }
      soltarVaga();
      emAndamento.delete(chave);
    }
  })();
  emAndamento.set(chave, promessa);
  return promessa;
}

return { gerarAudio, VOZ, TIMEOUT_VOZ_MS: TIMEOUT_MS };
})();

const VERSAO_SERVIDOR = '1.7';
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
    res.end(JSON.stringify({ ok: true, servico: 'mano-leo', versao: VERSAO_SERVIDOR, arquivoUnico: true, clientes: wss.clients.size, voz: VOZ, chaveAssinatura: !!chaveAssinaturaAtual, chaveEstado: estadoChaveAtual }));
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
//                       { "type": "diagnostico", "rota": "euler|antiga|euler+antiga",
//                         "eventosRecebidos": 0, "comentariosLidos": 0, "falasEnviadas": 0,
//                         "segundosNaSala": 0, "message": "(opcional, aviso na tela)" }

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
  let eulerTerminar = null;   // resolve a promessa de entrada na Euler
  let eulerReconnectTimer = null;
  let eulerFalhasSeguidas = 0;
  let comentariosLidos = 0;   // contador real de comentarios recebidos da live
  let eventosRecebidos = 0;   // todos os eventos da live (qualquer tipo)
  let eventosSemChat = 0;     // join/like/gift/viewers (prova que entrou na sala)
  let falasEnviadas = 0;      // falas ja mandadas para o aplicativo
  let rotaAtual = '';         // euler | antiga | euler+antiga
  let entrouNaSalaEm = 0;     // setado ao entrar por QUALQUER rota (v1.7)
  let ultimoComentarioEm = 0;
  let ultimoDiagnosticoEm = 0;
  let avisouSemChat60 = false;
  let vigiaChatAgindo = false;
  let aberturaFeita = false;  // abertura 1x por pedido de conexao, nao por reconexao
  let reservaSemEuler = false;
  const framesEuler = {};     // tipo de frame Euler -> contagem (diagnostico)
  // Geracao da conexao com a live: toda parada/troca de rota invalida os
  // handlers da conexao anterior. DISCONNECTED/close de conexao ja
  // substituida e ignorado, em vez de agendar reconexao em cima da nova
  // (era o loop de cair/reconectar/repetir abertura da v1.6).
  let geracaoConexao = 0;
  let geracaoPedido = 0;      // pedido connect/disconnect do aplicativo
  let verificacoesFechada = 0; // deteccao disse fechada N vezes seguidas
  let ultimoUsername = '';

  // ----- Fila de falas: todos os comentários, sem descartar, sem demora -----
  // O áudio começa a ser gerado assim que a fala entra na fila (prefetch em
  // paralelo, com limite de concorrência no módulo de voz), e a fala é enviada ao
  // aplicativo assim que o áudio fica pronto — sem esperar a fala anterior
  // terminar de tocar. Quem enfileira a reprodução é o aplicativo, uma de
  // cada vez, então não atropela e não sobra espera morta entre falas.
  const filaFalas = [];
  let enviandoFala = false;
  let itemAtualFala = null;

  function ritmoPorFila() {
    // Fila crescendo = voz um pouco mais rápida e respostas mais curtas,
    // para acompanhar o chat sem pular ninguém.
    if (filaFalas.length >= 10) return 1.38;
    if (filaFalas.length >= 5) return 1.28;
    if (filaFalas.length >= 2) return 1.18;
    return undefined; // ritmo padrão da voz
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

  function comTimeout(promessa, ms) {
    let timer = null;
    return Promise.race([
      Promise.resolve(promessa).catch(() => null),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  // Envia a fala uma unica vez, com audio ou so texto. O vigia da fila e o
  // caminho normal disputam por esta funcao; quem chegar primeiro envia e o
  // outro nao repete.
  function enviarFalaUmaVez(item, audio) {
    if (item.enviada || closed) return false;
    item.enviada = true;
    falasEnviadas += 1;
    const evento = {
      type: 'fala', texto: item.texto, motivo: item.motivo, user: item.user, idioma: IDIOMA,
      filaRestante: filaFalas.length, falasEnviadas, comentariosLidos,
    };
    if (audio) {
      evento.audioBase64 = audio.audioBase64;
      evento.audioMime = audio.audioMime;
      evento.duracaoMs = audio.duracaoMs;
      evento.voz = audio.voz;
    }
    send(ws, evento);
    log(`Mano Léo falou (${item.motivo}${audio ? ', com voz neural' : ', só texto'}; fila: ${filaFalas.length}): ${item.texto}`);
    return true;
  }

  // v1.7: a fila nunca trava. A espera pelo audio tem limite (a geracao ja
  // tem limite total no modulo de voz; aqui e o cinto de seguranca) e um
  // vigia destrava enviandoFala se qualquer coisa pendurar. Erro numa fala
  // nao para as proximas: ela sai so com texto e a fila anda.
  async function processarFila() {
    if (enviandoFala || filaFalas.length === 0 || closed) return;
    const item = filaFalas.shift();
    enviandoFala = true;
    itemAtualFala = item;
    const inicio = Date.now();
    const vigia = setTimeout(() => {
      if (itemAtualFala !== item) return;
      log('Vigia da fila: fala demorou demais; enviando so com texto e liberando a fila.');
      enviarFalaUmaVez(item, null);
      itemAtualFala = null;
      enviandoFala = false;
      processarFila();
    }, TIMEOUT_VOZ_MS + 4000);
    try {
      let audio = await comTimeout(item.audioPromise, TIMEOUT_VOZ_MS + 1000);
      const gasto = Date.now() - inicio;
      if (!audio && !item.enviada && filaFalas.length < 3 && gasto < 1500) {
        // Falha rapida da voz: uma segunda tentativa dentro do orcamento.
        audio = await comTimeout(gerarAudio(item.texto), TIMEOUT_VOZ_MS);
      }
      enviarFalaUmaVez(item, audio);
    } catch (e) {
      log('Erro ao enviar fala (segue so com texto): ' + (e && e.message ? e.message : e));
      try { enviarFalaUmaVez(item, null); } catch (e2) { /* socket fechado */ }
    } finally {
      clearTimeout(vigia);
      if (itemAtualFala === item) {
        // Nao espera a fala tocar: manda a proxima assim que o audio dela
        // estiver pronto. O aplicativo toca uma de cada vez, sem atropelar.
        setTimeout(() => {
          if (itemAtualFala === item) { itemAtualFala = null; enviandoFala = false; }
          processarFila();
        }, INTERVALO_MIN_FALA_MS);
      }
    }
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

  function fecharEuler() {
    if (eulerTimer) { clearTimeout(eulerTimer); eulerTimer = null; }
    if (eulerWs) {
      try { eulerWs.removeAllListeners(); eulerWs.close(); } catch (e) { /* ja fechado */ }
      eulerWs = null;
    }
    if (eulerTerminar) { const t = eulerTerminar; eulerTerminar = null; t(false); }
  }

  function fecharRotaAntiga() {
    if (live) {
      const conexao = live;
      live = null;
      try { conexao.disconnect(); } catch (e) { /* ja desconectado */ }
    }
  }

  // Para tudo e invalida os handlers da conexao anterior (geracao nova).
  function stopLive() {
    geracaoConexao += 1;
    if (timerBoasVindas) { clearTimeout(timerBoasVindas); timerBoasVindas = null; nomesBoasVindas = []; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (eulerReconnectTimer) { clearTimeout(eulerReconnectTimer); eulerReconnectTimer = null; }
    aoVivo = false;
    rotaAtual = '';
    entrouNaSalaEm = 0;
    reservaSemEuler = false;
    fecharEuler();
    fecharRotaAntiga();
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
    eventosRecebidos += 1;
    if (evento.type === 'comment') {
      if (comentarioDuplicado(evento)) {
        log('Comentário duplicado ignorado (mesmo evento entregue de novo).');
        return;
      }
      comentariosLidos += 1;
      ultimoComentarioEm = Date.now();
      evento.comentariosLidos = comentariosLidos;
      evento.eventosRecebidos = eventosRecebidos;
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
      eventosSemChat += 1;
      send(ws, { type: 'viewers', count: evento.count || 0, comentariosLidos, eventosRecebidos, falasEnviadas, rota: rotaAtual });
    }
  }

  function temChave() {
    return !!(opcoesConexao.signApiKey || CHAVE_ASSINATURA_ENV);
  }

  function diagnostico(extra) {
    return Object.assign({
      type: 'diagnostico', rota: rotaAtual || 'nenhuma',
      eventosRecebidos, comentariosLidos, falasEnviadas, eventosSemChat,
      temChave: temChave(),
      segundosNaSala: entrouNaSalaEm ? Math.round((Date.now() - entrouNaSalaEm) / 1000) : 0,
    }, extra || {});
  }

  function resumoFramesEuler() {
    const partes = Object.entries(framesEuler).map(([t, n]) => `${t}=${n}`);
    return partes.length ? partes.join(', ') : 'nenhum frame Euler ainda';
  }

  // Entrada na sala por QUALQUER rota passa por aqui. v1.7 corrige o bug da
  // v1.6: a rota antiga nao setava entrouNaSalaEm (ficava 0), entao o vigia
  // disparava ~15s depois de entrar, derrubava a conexao e empilhava
  // reconexoes em loop. Rota adicionada em paralelo nao reseta o relogio.
  function marcarAoVivo(username, roomId, rota) {
    const primeiraVez = !aoVivo;
    aoVivo = true;
    attempts = 0;
    bloqueiosSeguidos = 0;
    verificacoesFechada = 0;
    rotaAtual = rota;
    if (primeiraVez || !entrouNaSalaEm) {
      entrouNaSalaEm = Date.now();
      avisouSemChat60 = false;
      vigiaChatAgindo = false;
      ultimoDiagnosticoEm = 0;
    }
    ultimaAtividade = Date.now();
    log(`Conectado na live de @${username} pela rota ${rota}! Sala ${roomId || ''}`);
    let message = `Conectado na live de @${username} (rota ${rota}). O Mano Léo já está ouvindo os comentários!`;
    if (rota === 'antiga' && !temChave()) {
      message = `⚠️ Entrei na live de @${username} pela rota antiga, SEM chave: ` +
        'essa rota recebe entradas/curtidas, mas normalmente NÃO entrega o chat. ' +
        'Para ler os comentários, cole sua chave gratuita do Euler Stream nos Controles do aplicativo.';
    } else if (rota === 'antiga' && reservaSemEuler) {
      message = `⚠️ Entrei na live de @${username} pela rota antiga porque a Euler não confirmou. ` +
        'Sem a Euler, o chat pode não chegar. Continuo tentando a Euler em paralelo, sem derrubar esta conexão.';
    }
    send(ws, {
      type: 'status', status: 'ao_vivo', comentariosLidos, eventosRecebidos,
      falasEnviadas, rota: rotaAtual, message, roomId: roomId || null,
    });
    send(ws, diagnostico());
    ultimoDiagnosticoEm = Date.now();
    if (primeiraVez) {
      CHECKLIST_DIRETRIZES.forEach((linha) => log(linha));
      if (!aberturaFeita) {
        aberturaFeita = true;
        enfileirarFala(falaAbertura(), '', true);
      }
    }
  }

  function mensagemSemChat(segundos) {
    if (!temChave()) {
      return `⚠️ Entrei na live pela rota antiga (sem chave), já chegaram ${eventosRecebidos} eventos ` +
        `(entradas/curtidas), mas nenhum comentário em ${segundos}s. A rota antiga não lê o chat: ` +
        'cole sua chave gratuita do Euler Stream nos Controles para o Mano Léo ler os comentários. ' +
        'Não vou derrubar a conexão.';
    }
    if (rotaAtual.includes('euler')) {
      return `⚠️ Entrei pela rota Euler, já chegaram ${eventosRecebidos} eventos, mas nenhum comentário ` +
        `em ${segundos}s: a Euler ainda não entregou chat nesta live. Continuo conectado, sem derrubar, ` +
        'e sigo contando os eventos na tela.';
    }
    return `⚠️ Estou na live pela rota antiga, já chegaram ${eventosRecebidos} eventos, mas nenhum ` +
      `comentário em ${segundos}s. Vou tentar adicionar a rota Euler em paralelo, sem derrubar esta conexão.`;
  }

  // Diagnostico periodico + vigia do chat (v1.7):
  //  - a cada ~15s na live, manda os contadores reais para o aplicativo;
  //  - 60s na sala com eventos chegando e zero comentarios = aviso claro
  //    com a rota e o provavel motivo;
  //  - 2 min reais na sala sem chat = tenta ADICIONAR a Euler em paralelo
  //    (se houver chave) ou so avisa. NUNCA derruba a conexao que funciona
  //    (era o loop da v1.6).
  const vigiaChatTimer = setInterval(() => {
    if (closed || !aoVivo || !entrouNaSalaEm) return;
    const agora = Date.now();
    const segundosNaSala = Math.round((agora - entrouNaSalaEm) / 1000);
    if (agora - ultimoDiagnosticoEm >= 15000) {
      ultimoDiagnosticoEm = agora;
      send(ws, diagnostico());
      log(`Diagnóstico: rota=${rotaAtual} sala=${segundosNaSala}s eventos=${eventosRecebidos} ` +
        `comentários=${comentariosLidos} falas=${falasEnviadas} framesEuler[${resumoFramesEuler()}]`);
    }
    if (comentariosLidos > 0 || eventosRecebidos === 0) return;
    if (segundosNaSala >= 60 && !avisouSemChat60) {
      avisouSemChat60 = true;
      const message = mensagemSemChat(segundosNaSala);
      log(message);
      send(ws, { type: 'status', status: 'ao_vivo', comentariosLidos, eventosRecebidos, falasEnviadas, rota: rotaAtual, message });
      send(ws, diagnostico({ message }));
    }
    if (segundosNaSala >= 120 && !vigiaChatAgindo) {
      vigiaChatAgindo = true;
      const chave = opcoesConexao.signApiKey || CHAVE_ASSINATURA_ENV;
      if (chave && !rotaAtual.includes('euler') && !eulerWs && ultimoUsername) {
        const message = '⚠️ 2 minutos na sala sem comentários chegando. Adicionando a rota Euler ' +
          'em paralelo, sem derrubar a conexão atual...';
        log(message);
        send(ws, diagnostico({ message }));
        conectarEuler(ultimoUsername, chave, { paralelo: true }).then((entrou) => {
          if (!entrou && !closed && aoVivo && !eulerWs) agendarEulerParalelo(ultimoUsername);
        });
      } else {
        const message = mensagemSemChat(segundosNaSala);
        log('Vigia do chat (2 min, sem derrubar a conexão): ' + message);
        send(ws, diagnostico({ message }));
      }
    }
  }, 5000);

  async function connectLive(username) {
    ultimoUsername = username;
    stopLive();
    const meuPedido = geracaoPedido;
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
    if (closed || meuPedido !== geracaoPedido) return;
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
        if (entrou || closed || meuPedido !== geracaoPedido) return;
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
      if (entrou || closed || meuPedido !== geracaoPedido) return;
      // Euler nao confirmou em 20s (ou recusou): cai para a rota antiga
      // avisando a verdade, e o vigia tenta a Euler em paralelo depois.
      log('Rota Euler nao entrou; tentando a rota reserva (antiga).');
      send(ws, diagnostico({ message: '⚠️ A rota Euler não confirmou a entrada em 20s. ' +
        'Entrando pela rota antiga: sem a Euler, o chat pode não chegar. ' +
        'Vou tentar a Euler de novo em paralelo, sem derrubar a conexão.' }));
      conectarNaSala(username, deteccao.roomId, { reservaSemEuler: true });
      return;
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

  // Espera crescente para reconectar a Euler sem martelar nem empilhar.
  function esperaEuler() {
    const base = Math.min(60000, 5000 * Math.pow(2, Math.min(eulerFalhasSeguidas, 4)));
    return base + Math.floor(Math.random() * 2000);
  }

  // Agenda UMA nova tentativa da Euler em paralelo (cancela a anterior).
  function agendarEulerParalelo(username) {
    if (closed || (ultimoUsername && ultimoUsername !== username)) return;
    const meuPedido = geracaoPedido;
    if (eulerReconnectTimer) clearTimeout(eulerReconnectTimer);
    const espera = esperaEuler();
    log(`Nova tentativa da rota Euler em paralelo em ${Math.round(espera / 1000)}s para @${username}.`);
    eulerReconnectTimer = setTimeout(() => {
      eulerReconnectTimer = null;
      if (closed || meuPedido !== geracaoPedido || ultimoUsername !== username ||
          !aoVivo || eulerWs || rotaAtual.includes('euler')) return;
      // Chat fluindo ha pouco: nao precisa de outra rota agora.
      if (comentariosLidos > 0 && Date.now() - ultimoComentarioEm < 60000) return;
      const chave = opcoesConexao.signApiKey || CHAVE_ASSINATURA_ENV;
      if (!chave) return;
      conectarEuler(username, chave, { paralelo: true }).then((entrou) => {
        if (!entrou && !closed && aoVivo && !eulerWs) {
          eulerFalhasSeguidas += 1;
          agendarEulerParalelo(username);
        }
      });
    }, espera);
  }

  // Tenta entrar pela rota Euler. Resolve true se entrou na sala; false se
  // nao entrou (offline, chave recusada, timeout de 20s) para quem chamou
  // decidir a reserva/espera. Com { paralelo: true }, ADICIONA a Euler sem
  // derrubar a rota antiga que ja esta na sala. Nunca fica pendurado.
  function conectarEuler(username, chave, opcoes) {
    const paralelo = !!(opcoes && opcoes.paralelo);
    if (paralelo && eulerWs) return Promise.resolve(false);
    return new Promise((resolve) => {
      if (!paralelo) stopLive();
      const minhaGeracao = geracaoConexao;
      const atual = () => !closed && minhaGeracao === geracaoConexao;
      if (!paralelo) {
        send(ws, { type: 'status', status: 'entrando',
          message: `✅ Live de @${username} encontrada! Entrando na sala...` });
      }
      log(`Entrando na live de @${username} pela rota Euler Stream${paralelo ? ' (em paralelo)' : ''}...`);
      const url = 'wss://ws.eulerstream.com?uniqueId=' + encodeURIComponent(username) +
        '&apiKey=' + encodeURIComponent(chave);
      let resolvido = false;
      let entrou = false;
      const terminar = (ok) => {
        if (eulerTimer) { clearTimeout(eulerTimer); eulerTimer = null; }
        if (eulerTerminar === terminar) eulerTerminar = null;
        if (!resolvido) { resolvido = true; resolve(ok); }
      };
      eulerTerminar = terminar;
      let sock;
      try { sock = new WsClient(url); } catch (e) { terminar(false); return; }
      eulerWs = sock;
      eulerTimer = setTimeout(() => {
        if (!entrou) {
          log('Rota Euler nao confirmou a sala em 20s; fechando essa tentativa.');
          if (eulerWs === sock) eulerWs = null;
          try { sock.removeAllListeners(); sock.close(); } catch (e) { /* ja fechado */ }
          terminar(false);
        }
      }, 20000);
      sock.on('message', (raw) => {
        if (!atual() || eulerWs !== sock) return; // conexao substituida
        let frame;
        try { frame = JSON.parse(raw.toString()); } catch (e) { return; }
        const mensagens = Array.isArray(frame.messages) ? frame.messages
          : (frame.type ? [frame] : []);
        if (mensagens.length === 0) {
          framesEuler['(frame sem mensagens)'] = (framesEuler['(frame sem mensagens)'] || 0) + 1;
        }
        for (const m of mensagens) {
          const tipo = m.type || m.event || '(sem tipo)';
          if (!framesEuler[tipo]) log(`Euler: primeiro frame do tipo ${tipo}.`);
          framesEuler[tipo] = (framesEuler[tipo] || 0) + 1;
          const dados = m.data || m.payload || m;
          if (tipo === 'roomInfo' || tipo === 'workerInfo') {
            const sala = dados.roomInfo || dados.room || dados;
            const roomId = sala.roomId || sala.id || '';
            const statusSala = sala.status;
            if (tipo === 'roomInfo' && (statusSala === 4 || sala.isLive === false)) {
              log(`Rota Euler: @${username} nao esta ao vivo.`);
              if (eulerWs === sock) eulerWs = null;
              terminar(false);
              try { sock.removeAllListeners(); sock.close(); } catch (e) {}
              return;
            }
            if (!entrou) {
              entrou = true;
              eulerFalhasSeguidas = 0;
              marcarAoVivo(username, roomId, live ? 'euler+antiga' : 'euler');
              terminar(true);
            }
            continue;
          }
          if (!entrou && /^Webcast/.test(tipo)) {
            entrou = true;
            eulerFalhasSeguidas = 0;
            marcarAoVivo(username, '', live ? 'euler+antiga' : 'euler');
            terminar(true);
          }
          tratarMensagemEuler(tipo, dados);
        }
      });
      sock.on('error', (err) => {
        if (!atual() || eulerWs !== sock) return;
        log('Rota Euler erro: ' + (err && err.message ? err.message : err));
        if (!entrou) terminar(false);
      });
      sock.on('close', (codigo) => {
        if (!atual() || eulerWs !== sock) return; // ja substituida: ignora
        eulerWs = null;
        if (eulerTimer) { clearTimeout(eulerTimer); eulerTimer = null; }
        if (!entrou) {
          log(`Rota Euler fechou antes de entrar (codigo ${codigo}).`);
          terminar(false);
          return;
        }
        eulerFalhasSeguidas += 1;
        if (live) {
          // A rota antiga continua na sala: nao declara queda nem derruba.
          rotaAtual = 'antiga';
          const message = '⚠️ A rota Euler caiu, mas continuo na live pela rota antiga. ' +
            'Tentando a Euler de novo em paralelo (o chat pode pausar até ela voltar).';
          log(message);
          send(ws, { type: 'status', status: 'ao_vivo', comentariosLidos, eventosRecebidos, falasEnviadas, rota: rotaAtual, message });
          agendarEulerParalelo(username);
          return;
        }
        aoVivo = false;
        rotaAtual = '';
        entrouNaSalaEm = 0;
        const esperaMs = esperaEuler();
        const esperaSeg = Math.round(esperaMs / 1000);
        send(ws, { type: 'status', status: 'erro', proximaTentativaSeg: esperaSeg, comentariosLidos,
          message: `A conexão com a live caiu. Reconectando em ${esperaSeg}s... ` +
            `(comentários lidos até aqui: ${comentariosLidos})` });
        scheduleReconnect(username, esperaMs);
      });
    });
  }

  async function conectarNaSala(username, roomId, opcoes) {
    stopLive();
    reservaSemEuler = !!(opcoes && opcoes.reservaSemEuler);
    const minhaGeracao = geracaoConexao;
    send(ws, { type: 'status', status: 'entrando', message: `✅ Live de @${username} encontrada! Entrando na sala...` });
    log(`Live de @${username} encontrada. Entrando na sala pela rota antiga...`);

    const opcoesConexaoSala = {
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
    if (chaveCliente) opcoesConexaoSala.apiKey = chaveCliente;
    if (opcoesConexao.sessionId && opcoesConexao.ttTargetIdc) {
      // Cookie da própria conta dele (opcional): ajuda quando o TikTok
      // desconfia do IP do servidor. Nunca é registrado no log.
      opcoesConexaoSala.session = {
        cookie: {
          type: 'cookie',
          value: { sessionId: opcoesConexao.sessionId, ttTargetIdc: opcoesConexao.ttTargetIdc },
        },
      };
      opcoesConexaoSala.authenticateWs = true;
    }
    const conexao = new TikTokLiveConnection(username, opcoesConexaoSala);
    live = conexao;
    // Handler de conexao ja substituida nao faz nada (v1.7).
    const atual = () => !closed && minhaGeracao === geracaoConexao && live === conexao;

    conexao.on(WebcastEvent.CHAT, (d) => {
      if (!atual()) return;
      tratarEventoLive({
        type: 'comment',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
        eventId: String(d.msgId || (d.common && d.common.msgId) || ''),
        text: d.comment || '',
      });
    });

    conexao.on(WebcastEvent.GIFT, (d) => {
      if (!atual()) return;
      tratarEventoLive({
        type: 'gift',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
        giftName: d.giftDetails?.giftName || d.giftName || 'presente',
        count: d.repeatCount || 1,
        diamonds: d.giftDetails?.diamondCount || 0,
        repeatEnd: d.repeatEnd,
      });
    });

    conexao.on(WebcastEvent.LIKE, (d) => {
      if (!atual()) return;
      tratarEventoLive({
        type: 'like',
        user: d.user?.uniqueId || '',
        count: d.likeCount || 1,
        total: d.totalLikeCount || 0,
      });
    });

    conexao.on(WebcastEvent.MEMBER, (d) => {
      if (!atual()) return;
      tratarEventoLive({
        type: 'join',
        user: d.user?.uniqueId || '',
        nickname: d.user?.nickname || '',
      });
    });

    conexao.on(WebcastEvent.ROOM_USER, (d) => {
      if (!atual()) return;
      tratarEventoLive({ type: 'viewers', count: d.viewerCount || d.totalUser || d.total || 0 });
    });

    conexao.on(ControlEvent.DISCONNECTED, () => {
      if (!atual()) return; // queda de conexao substituida: ignora
      if (eulerWs) {
        // Euler continua na sala: nao declara queda nem agenda reconexao.
        live = null;
        rotaAtual = 'euler';
        log('Rota antiga caiu, mas a Euler continua na sala.');
        send(ws, diagnostico({ message: 'A rota antiga caiu, mas continuo na live pela rota Euler.' }));
        return;
      }
      aoVivo = false;
      rotaAtual = '';
      entrouNaSalaEm = 0;
      log(`A conexão com a live de @${username} caiu.`);
      const esperaSeg = Math.round(esperaProximaTentativa() / 1000);
      send(ws, {
        type: 'status',
        status: 'erro',
        proximaTentativaSeg: esperaSeg,
        comentariosLidos, eventosRecebidos, falasEnviadas,
        message: `A conexão com a live de @${username} caiu. Reconectando em ${esperaSeg}s...`,
      });
      scheduleReconnect(username);
    });

    try {
      // Tempo limite: se o TikTok não responder em 25s, avisa e tenta de
      // novo, em vez de ficar pendurado sem status.
      const state = await Promise.race([
        conexao.connect(roomId || undefined),
        new Promise((_, reject) => setTimeout(
          () => reject(new Error('timeout: o TikTok demorou demais para responder')), 25000)),
      ]);
      if (!atual()) {
        // Substituida enquanto entrava: fecha esta e nao mexe na nova.
        try { conexao.disconnect(); } catch (e) { /* ja fechada */ }
        return;
      }
      // marcarAoVivo seta entrouNaSalaEm tambem na rota antiga (bug v1.6).
      marcarAoVivo(username, state.roomId || roomId || '', 'antiga');
      if (reservaSemEuler) agendarEulerParalelo(username);
    } catch (err) {
      if (!atual()) return; // erro de conexao substituida: ignora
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
    // Nunca empilha timers: um agendamento novo cancela o anterior (v1.7).
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    const wait = esperaMs || esperaProximaTentativa();
    log(`Nova tentativa em ${Math.round(wait / 1000)}s para @${username}.`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connectLive(username); }, wait);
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
      // Pedido novo: contadores e abertura do zero.
      geracaoPedido += 1;
      const meuPedido = geracaoPedido;
      comentariosLidos = 0;
      eventosRecebidos = 0;
      eventosSemChat = 0;
      falasEnviadas = 0;
      aberturaFeita = false;
      eulerFalhasSeguidas = 0;
      for (const t of Object.keys(framesEuler)) delete framesEuler[t];
      // Chave gratuita própria e cookie opcional vêm do aplicativo e ficam
      // só na memória do servidor (nunca no log, nunca em arquivo).
      const chaveRecebida = limparChave(msg.signApiKey);
      if (chaveRecebida) {
        aplicarChaveAssinatura(chaveRecebida);
        // Valida ANTES de procurar a live: chave errada avisa na hora, com o
        // conserto, em vez de barrar na entrada com mensagem confusa.
        validarChave(chaveRecebida).then((estado) => {
          estadoChaveAtual = estado;
          if (closed || meuPedido !== geracaoPedido) return;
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
      geracaoPedido += 1;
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
