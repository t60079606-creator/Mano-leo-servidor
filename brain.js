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

module.exports = { gerarResposta, falaAbertura, temOfensa, temConteudoBloqueado, limparNome, IDIOMA };
