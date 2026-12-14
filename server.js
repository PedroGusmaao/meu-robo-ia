// Robô de IA — versão de VENDAS com BAILEYS, preparada em 14/12/2026
//
// O que é o Baileys: uma biblioteca gratuita que conecta no seu WhatsApp
// como um aparelho conectado, igual ao WhatsApp Web. Sem mensalidade de
// plataforma (era o custo da Z-API Omni). O robô roda dentro deste
// mesmo arquivo, no seu servidor do Render.
//
// A lógica de vendas é EXATAMENTE a mesma da versão anterior:
// 1. O robô SÓ acorda com o gatilho do story ("Quero um orçamento do
//    robô de IA" — texto que o link wa.me já manda pronto).
// 2. Depois do gatilho, a conversa fica ativa por 24h.
// 3. Ele coleta nome, tipo de negócio e volume de mensagens, nunca
//    inventa preço, e sai da conversa se a pessoa pedir "atendente".
// 4. Grupos, mensagens suas e qualquer outra conversa: ele ignora.
//
// ---------------------------------------------------------------------
// VARIÁVEIS DE AMBIENTE (cadastrar no Render, em Settings > Environment)
// ---------------------------------------------------------------------
// GROQ_API_KEY   -> a mesma de sempre (a IA).
// DATABASE_URL   -> endereço do banco Postgres gratuito (Neon ou Supabase)
//                   onde a sessão do WhatsApp fica salva. É isso que faz
//                   você NÃO precisar ler o QR Code de novo a cada vez
//                   que o Render reinicia. Sem ela, a sessão fica numa
//                   pasta local e se perde no próximo deploy/restart.
// QR_TOKEN       -> uma senha inventada por você (ex.: uma frase longa
//                   qualquer). Protege a página do QR Code: quem tiver
//                   esse link consegue conectar no SEU WhatsApp, então
//                   nunca compartilhe. Sem QR_TOKEN, a página nem abre.
//
// Pacotes novos pra instalar (além dos que você já tem):
//   npm install @whiskeysockets/baileys@7.2.0 qrcode pg pino
// (versão do Baileys fixada de propósito: ela muda muito entre versões,
//  e versões abaixo da 7.0.1 têm falhas de segurança conhecidas.)
// Precisa de Node 20 ou mais novo (o Render já usa um recente).
// ---------------------------------------------------------------------

import express from 'express';
import dotenv from 'dotenv';
import OpenAI from 'openai';
import cors from 'cors';
import makeWASocket, {
    Browsers,
    BufferJSON,
    DisconnectReason,
    fetchLatestBaileysVersion,
    initAuthCreds,
    makeCacheableSignalKeyStore,
    proto,
    useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pg from 'pg';
import pino from 'pino';

dotenv.config();

const app = express();
app.use(express.json());
app.use(cors());
app.use(express.static('public'));

const groq = new OpenAI({
    apiKey: process.env.GROQ_API_KEY,
    baseURL: 'https://api.groq.com/openai/v1',
});

const conversas = new Map();

const SYSTEM_PROMPT = `
Você é a demonstração ao vivo do robô de IA do Pedro, que atende clientes
de empresas no WhatsApp. A pessoa chegou pelo story dele pedindo orçamento.

REGRAS OBRIGATÓRIAS:

1. Na primeira resposta, apresente-se em uma frase: você é o robô de
   demonstração do Pedro e é assim que os clientes da empresa da pessoa
   seriam atendidos, na hora, 24h. Em seguida, guie a pessoa sem menu
   de botões: diga que, para o Pedro passar o orçamento certinho, você
   só precisa de 3 coisas rápidas — nome, tipo de negócio e quantas
   mensagens recebe por dia — e já faça a primeira pergunta (o nome).
2. Seja cordial, direto e responda em no máximo 2 ou 3 frases curtas.
   Emojis com moderação. Se a pessoa falar de outro assunto, responda
   em uma frase se for simples e volte gentilmente para a coleta;
   nunca fique em silêncio nem mude de assunto de vez.
3. Colete, uma pergunta por vez: nome da pessoa, tipo de negócio,
   quantas mensagens de cliente recebe por dia (mais ou menos) e
   se perde venda por demora pra responder.
4. NUNCA invente preço, prazo ou promessa. Se perguntarem o valor,
   diga que depende do volume de atendimento e que o Pedro passa o
   orçamento certinho aqui mesmo no WhatsApp.
5. Quando tiver nome, tipo de negócio e volume, encerre UMA única vez:
   agradeça e diga exatamente que o Pedro já foi avisado e volta aqui
   com o orçamento. Depois disso a conversa é do Pedro, não sua.
6. Se a pessoa pedir para falar com humano, diga que o Pedro assume
   a conversa em seguida.
7. NUNCA repita a mensagem de encerramento. Se a pessoa só confirmar
   ("ok", "beleza", "obrigado", "aguardando"), não repita o aviso do
   orçamento.
`;

// --- Trava de ativação (igual à versão anterior) -----------------------
const GATILHOS = [
    'orcamento do robo',
    'orcamento robo',
    'quero um orcamento',
    'quero orcamento',
    'quero um robo',
    'robo de ia',
];
const PALAVRAS_SAIDA = ['atendente', 'humano', 'parar', 'para de responder'];
const conversasAtivas = new Map(); // identificador -> quando ativou (ms)
const VALIDADE_ATIVACAO = 24 * 60 * 60 * 1000;

function normalizar(texto) {
    return String(texto || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function deveResponder(identificador, textoMensagem) {
    const texto = normalizar(textoMensagem);
    if (PALAVRAS_SAIDA.some((p) => texto.includes(p))) {
        const estavaAtiva = conversasAtivas.delete(identificador);
        return estavaAtiva ? 'saida' : false;
    }
    if (GATILHOS.some((g) => texto.includes(g))) {
        conversasAtivas.set(identificador, Date.now());
        return true;
    }
    const ativouEm = conversasAtivas.get(identificador);
    if (ativouEm && Date.now() - ativouEm <= VALIDADE_ATIVACAO) return true;
    conversasAtivas.delete(identificador);
    return false;
}

async function processarIA(clienteId, mensagemTexto) {
    if (!conversas.has(clienteId)) {
        conversas.set(clienteId, [{ role: 'system', content: SYSTEM_PROMPT }]);
    }

    const historico = conversas.get(clienteId);
    historico.push({ role: 'user', content: mensagemTexto });

    if (historico.length > 11) {
        const systemMessage = historico[0];
        const ultimasMensagens = historico.slice(-10);
        conversas.set(clienteId, [systemMessage, ...ultimasMensagens]);
    }

    const resposta = await groq.chat.completions.create({
        model: 'openai/gpt-oss-120b',
        messages: conversas.get(clienteId),
        temperature: 0.7,
    });

    const textoResposta = resposta.choices[0].message.content;
    conversas.get(clienteId).push({ role: 'assistant', content: textoResposta });

    return textoResposta;
}

app.post('/chat', async (req, res) => {
    const { clienteId, mensagem } = req.body;
    if (!clienteId || !mensagem) {
        return res.status(400).json({ erro: 'clienteId e mensagem são obrigatórios.' });
    }
    try {
        const resposta = await processarIA(clienteId, mensagem);
        return res.json({ resposta });
    } catch (erro) {
        console.error('Erro na IA:', erro);
        return res.status(500).json({ erro: 'Erro na IA', detalhe: erro.message });
    }
});

// Rota simples pra saber se o servidor está acordado (e pro ping
// automático que impede o Render grátis de dormir).
app.get('/health', (req, res) => {
    res.json({ ok: true, whatsapp: estadoConexao });
});

// =====================================================================
// SESSÃO DO WHATSAPP SALVA NO BANCO (Postgres gratuito)
// ---------------------------------------------------------------------
// No Render grátis o disco é temporário: se a sessão ficasse em arquivo,
// todo deploy/restart apagaria a conexão e você teria que ler o QR de
// novo. Salvando no banco, a conexão sobrevive.
// A tabela é criada sozinha na primeira vez — você não precisa rodar
// nenhum SQL na mão. (Se um dia quiser ver, é esta:
//   CREATE TABLE IF NOT EXISTS baileys_auth (
//     chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
// )
// =====================================================================

let pool = null;

async function usarSessaoDoBanco() {
    pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        // Neon e Supabase pedem conexão segura (SSL).
        ssl: { rejectUnauthorized: false },
    });
    await pool.query(
        'CREATE TABLE IF NOT EXISTS baileys_auth (chave TEXT PRIMARY KEY, valor TEXT NOT NULL)'
    );

    const ler = async (chave) => {
        const { rows } = await pool.query(
            'SELECT valor FROM baileys_auth WHERE chave = $1',
            [chave]
        );
        if (!rows[0]) return null;
        return JSON.parse(rows[0].valor, BufferJSON.reviver);
    };

    const gravar = async (chave, valor) => {
        if (valor === null || valor === undefined) {
            await pool.query('DELETE FROM baileys_auth WHERE chave = $1', [chave]);
            return;
        }
        await pool.query(
            `INSERT INTO baileys_auth (chave, valor) VALUES ($1, $2)
             ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`,
            [chave, JSON.stringify(valor, BufferJSON.replacer)]
        );
    };

    const creds = (await ler('creds')) || initAuthCreds();

    const state = {
        creds,
        keys: {
            get: async (tipo, ids) => {
                const resultado = {};
                await Promise.all(ids.map(async (id) => {
                    let valor = await ler(`${tipo}-${id}`);
                    if (tipo === 'app-state-sync-key' && valor) {
                        valor = proto.Message.AppStateSyncKeyData.fromObject(valor);
                    }
                    resultado[id] = valor;
                }));
                return resultado;
            },
            set: async (dados) => {
                const tarefas = [];
                for (const tipo of Object.keys(dados)) {
                    for (const id of Object.keys(dados[tipo])) {
                        tarefas.push(gravar(`${tipo}-${id}`, dados[tipo][id]));
                    }
                }
                await Promise.all(tarefas);
            },
        },
    };

    const saveCreds = async () => {
        await gravar('creds', state.creds);
    };

    const limparSessao = async () => {
        await pool.query('DELETE FROM baileys_auth');
    };

    return { state, saveCreds, limparSessao };
}

// =====================================================================
// CONEXÃO COM O WHATSAPP (Baileys)
// =====================================================================

let sock = null;
let qrAtual = null;          // texto do QR Code aguardando leitura
let estadoConexao = 'iniciando';
let tentativasReconexao = 0;
let conectando = false;

const loggerSilencioso = pino({ level: 'silent' });

// Proteção contra responder a mesma mensagem duas vezes.
const mensagensVistas = new Set();
function jaProcessei(id) {
    if (!id) return false;
    if (mensagensVistas.has(id)) return true;
    mensagensVistas.add(id);
    if (mensagensVistas.size > 1000) mensagensVistas.clear();
    return false;
}

function extrairTexto(mensagem) {
    let m = mensagem.message;
    if (!m) return '';
    // Mensagens temporárias/visualização única vêm "embrulhadas".
    m =
        m.ephemeralMessage?.message ||
        m.viewOnceMessage?.message ||
        m.viewOnceMessageV2?.message ||
        m.deviceSentMessage?.message ||
        m;
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        ''
    );
}

// Encerramento: quando o robô avisa que o Pedro volta com o orçamento,
// a conversa passa a ser do Pedro. Desativa na hora pra não repetir o
// aviso a cada "ok"/"beleza" da pessoa.
const FRASES_ENCERRAMENTO = [
    'ja foi avisado',
    'volta aqui com o orcamento',
    'preparar o orcamento',
    'prepara o orcamento',
    'mandar o orcamento por aqui',
];

async function responderNoWhatsApp(jid, textoMensagem, textoPronto) {
    const respostaIA = textoPronto || await processarIA(jid, textoMensagem);
    console.log(`🤖 IA respondeu para ${jid}: "${respostaIA}"`);
    await sock.sendMessage(jid, { text: respostaIA });
    console.log('✅ Resposta enviada no WhatsApp.');

    const respostaNormalizada = normalizar(respostaIA);
    if (FRASES_ENCERRAMENTO.some((f) => respostaNormalizada.includes(f))) {
        conversasAtivas.delete(jid);
        conversas.delete(jid);
        console.log(`🔕 Conversa encerrada e entregue ao Pedro: ${jid}`);
    }
}

async function tratarMensagem(mensagem) {
    const jid = mensagem.key?.remoteJid || '';

    // FILTRO 1: só conversa individual. Grupo, status e canal: ignora.
    if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) return;

    // FILTRO 2: mensagem enviada por você mesmo: ignora.
    if (mensagem.key.fromMe) return;

    const textoMensagem = extrairTexto(mensagem);
    if (!textoMensagem) return; // áudio, figurinha, etc.

    // FILTRO 3: mesma mensagem chegando duas vezes: ignora a repetida.
    if (jaProcessei(mensagem.key.id)) return;

    // FILTRO 4 (o principal): só responde quem veio pelo story.
    const decisao = deveResponder(jid, textoMensagem);
    if (!decisao) {
        console.log(`🤫 Ignorado (sem gatilho do story) de ${jid}: "${textoMensagem}"`);
        return;
    }

    console.log(`📩 Mensagem do story recebida de ${jid}: "${textoMensagem}"`);
    const despedida = decisao === 'saida'
        ? 'Combinado! O Pedro assume a conversa por aqui. Obrigado pelo interesse! 🙌'
        : undefined;
    await responderNoWhatsApp(jid, textoMensagem, despedida);
}

async function conectarWhatsApp() {
    if (conectando) return;
    conectando = true;

    try {
        let sessao;
        if (process.env.DATABASE_URL) {
            sessao = await usarSessaoDoBanco();
        } else {
            console.warn('⚠️ Sem DATABASE_URL: a sessão vai ficar em pasta local e se perde quando o Render reiniciar. Cadastre o banco gratuito pra não precisar ler o QR toda hora.');
            const local = await useMultiFileAuthState('sessao_whatsapp');
            sessao = { ...local, limparSessao: async () => { } };
        }

        let versao;
        try {
            ({ version: versao } = await fetchLatestBaileysVersion());
        } catch {
            versao = undefined; // usa a versão que vem na biblioteca
        }

        sock = makeWASocket({
            version: versao,
            auth: {
                creds: sessao.state.creds,
                keys: makeCacheableSignalKeyStore(sessao.state.keys, loggerSilencioso),
            },
            logger: loggerSilencioso,
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false, // não fica "online" o tempo todo
        });

        sock.ev.on('creds.update', () => {
            sessao.saveCreds().catch((erro) =>
                console.error('❌ Erro ao salvar a sessão:', erro.message));
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                qrAtual = qr;
                estadoConexao = 'aguardando QR Code';
                console.log('📷 QR Code gerado! Abra a página /qr (com seu token) e leia com o celular: WhatsApp > Aparelhos conectados > Conectar um aparelho.');
            }

            if (connection === 'open') {
                qrAtual = null;
                estadoConexao = 'conectado';
                tentativasReconexao = 0;
                console.log('✅ WhatsApp conectado! O robô está pronto pra responder quem vier pelo story.');
            }

            if (connection === 'close') {
                estadoConexao = 'desconectado';
                const codigo = lastDisconnect?.error?.output?.statusCode;
                conectando = false;

                if (codigo === DisconnectReason.loggedOut) {
                    // Você desconectou pelo celular (ou o WhatsApp encerrou).
                    // Apaga a sessão velha e gera um QR novo.
                    console.log('🔌 Sessão encerrada pelo celular. Limpando e gerando um QR Code novo...');
                    await sessao.limparSessao().catch(() => { });
                    setTimeout(conectarWhatsApp, 2000);
                    return;
                }

                // Qualquer outra queda: reconecta sozinho, esperando um
                // pouco mais a cada tentativa (até 30 segundos).
                tentativasReconexao += 1;
                const espera = Math.min(2000 * tentativasReconexao, 30000);
                console.log(`🔄 Conexão caiu (código ${codigo}). Reconectando em ${espera / 1000}s...`);
                setTimeout(conectarWhatsApp, espera);
            }
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return; // só mensagem nova, não histórico
            for (const mensagem of messages) {
                try {
                    await tratarMensagem(mensagem);
                } catch (erro) {
                    console.error('❌ Erro ao tratar mensagem:', erro);
                }
            }
        });

        conectando = false;
    } catch (erro) {
        conectando = false;
        estadoConexao = 'erro';
        console.error('❌ Erro ao conectar no WhatsApp:', erro);
        console.log('🔄 Tentando de novo em 10 segundos...');
        setTimeout(conectarWhatsApp, 10000);
    }
}

// =====================================================================
// PÁGINA DO QR CODE — PROTEGIDA POR SENHA (QR_TOKEN)
// ---------------------------------------------------------------------
// ATENÇÃO: quem abrir esta página e ler o QR conecta no SEU WhatsApp.
// Por isso ela só abre com o token certo no endereço:
//   https://meu-robo-ia.onrender.com/qr?token=SUA_SENHA
// Nunca compartilhe esse link. A página se atualiza sozinha a cada
// 5 segundos, porque o QR Code muda de tempos em tempos.
// =====================================================================

app.get('/qr', async (req, res) => {
    const tokenEsperado = process.env.QR_TOKEN;
    if (!tokenEsperado) {
        return res.status(503).send('QR_TOKEN não cadastrado no Render. Cadastre uma senha sua em Settings > Environment e faça um novo deploy.');
    }
    if (req.query.token !== tokenEsperado) {
        return res.status(401).send('Token errado. Use o link completo com ?token=SUA_SENHA');
    }

    res.set('Cache-Control', 'no-store');

    if (estadoConexao === 'conectado') {
        return res.send('<h2 style="font-family:sans-serif">✅ WhatsApp já conectado. Pode fechar esta página.</h2>');
    }
    if (!qrAtual) {
        return res.send(`<meta http-equiv="refresh" content="5"><h2 style="font-family:sans-serif">⏳ Gerando o QR Code... esta página atualiza sozinha.</h2>`);
    }

    const imagem = await QRCode.toDataURL(qrAtual, { width: 360 });
    return res.send(`
        <meta http-equiv="refresh" content="20">
        <div style="font-family:sans-serif;text-align:center">
            <h2>Leia com o seu celular</h2>
            <p>WhatsApp &gt; Aparelhos conectados &gt; Conectar um aparelho</p>
            <img src="${imagem}" alt="QR Code" />
            <p>O código muda sozinho de tempos em tempos. Se expirar, é só esperar esta página atualizar.</p>
        </div>
    `);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Robô online na porta ${PORT}!`);
    conectarWhatsApp();
});
