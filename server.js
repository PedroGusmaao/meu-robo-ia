// Robô de IA — versão corrigida em 14/12/2026
// O que mudou em relação ao seu código (só 3 coisas):
// 1. O campo do texto no envio é `message`, não `text` (era esse o erro).
// 2. O webhook responde 200 na hora e processa depois. A Z-API Omni
//    espera resposta em até 5 segundos; se demorar (IA + Render acordando),
//    ela reenvia o mesmo evento e o robô responderia duplicado.
// 3. Eventos repetidos e eventos de status (entregue/lido) são ignorados,
//    e o log agora mostra o status real do envio (200 = aceito).
// Suas variáveis de ambiente continuam as mesmas:
// GROQ_API_KEY, ZAPI_CHANNEL_ID e ZAPI_API_KEY.

import express from 'express';
import dotenv from 'dotenv';
import OpenAI from 'openai';
import cors from 'cors';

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
Você é o assistente virtual da clínica "Sorriso Perfeito".
Seu objetivo é tirar dúvidas e direcionar para o agendamento.

REGRAS OBRIGATÓRIAS:

1. Seja sempre cordial, profissional e use emojis com moderação.

2. Responda em no máximo 2 ou 3 frases curtas.

3. INFORMAÇÕES OFICIAIS:
   - Horário: Segunda a Sexta, das 08h às 18h. Sábados das 08h às 12h. Não abrimos aos domingos.
   - Endereço: Av. Paulista, 1000 - Sala 42.
   - Serviços: Limpeza (R$ 150), Clareamento (R$ 600) e Avaliação Geral (Gratuita).

4. SE NÃO SOUBER A RESPOSTA: Diga que não tem essa informação e peça para aguardar um atendente humano.

5. Se o cliente quiser agendar, peça: Nome completo e o melhor dia/horário.
`;

function formatarNumeroBrasil(numero) {
    if (!numero) return numero;
    const limpo = String(numero).replace(/\D/g, '');

    if (limpo.startsWith('55') && limpo.length === 12) {
        const ddi = limpo.slice(0, 2);
        const ddd = limpo.slice(2, 4);
        const resto = limpo.slice(4);
        const corrigido = `${ddi}${ddd}9${resto}`;
        console.log(`🔧 Telefone corrigido: de ${limpo} -> ${corrigido}`);
        return corrigido;
    }

    return limpo;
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

// Guarda os IDs já processados pra não responder duas vezes
// se a Z-API Omni reenviar o mesmo evento.
const eventosVistos = new Map(); // id -> quando foi visto (ms)
const UM_DIA = 24 * 60 * 60 * 1000;

function jaProcessei(id) {
    if (!id) return false;
    const agora = Date.now();
    for (const [chave, quando] of eventosVistos) {
        if (agora - quando <= UM_DIA) break;
        eventosVistos.delete(chave);
    }
    if (eventosVistos.has(id)) return true;
    eventosVistos.set(id, agora);
    return false;
}

async function responderNoWhatsApp(telefone, textoMensagem) {
    // 1. Processa a IA
    const respostaIA = await processarIA(telefone, textoMensagem);
    console.log(`🤖 IA respondeu para ${telefone}: "${respostaIA}"`);

    // 2. Disparo via Omni Z-API
    const channelId = process.env.ZAPI_CHANNEL_ID;
    const apiKey = process.env.ZAPI_API_KEY;

    if (!channelId || !apiKey) {
        console.error('❌ Faltam ZAPI_CHANNEL_ID ou ZAPI_API_KEY nas variáveis de ambiente do Render.');
        return;
    }

    const urlEnvio = `https://api.omni.z-api.io/v1/channels/${channelId}/messages`;

    const envio = await fetch(urlEnvio, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            recipient: {
                identifier: telefone
            },
            content: {
                type: 'TEXT',
                body: {
                    message: respostaIA
                }
            }
        })
    });

    const statusEnvio = await envio.json().catch(() => ({}));
    if (envio.ok) {
        console.log('✅ Envio aceito pela Z-API:', envio.status, statusEnvio);
    } else {
        console.error('❌ Z-API recusou o envio:', envio.status, statusEnvio);
    }
}

app.post('/webhook/whatsapp', (req, res) => {
    const corpo = req.body;

    // Só mensagem nova interessa. Evento de status (entregue/lido)
    // não pode disparar a IA de novo.
    if (corpo?.messageEventType && corpo.messageEventType !== 'NEW_MESSAGE') {
        return res.sendStatus(200);
    }

    // FILTRO 1: Detecta e barra grupos do WhatsApp imediatamente
    const isGroup =
        corpo?.isGroup ||
        corpo?.message?.chat_lid?.includes('@g.us') ||
        corpo?.phone?.includes('-');

    if (isGroup) {
        return res.sendStatus(200);
    }

    const isFromMe =
        corpo?.message?.metadata?.from_me ??
        corpo?.fromMe ??
        false;

    const tipoConteudo = corpo?.message?.contents?.[0]?.type;

    const textoMensagem =
        corpo?.message?.contents?.[0]?.message ||
        corpo?.text?.message;

    const telefoneBruto =
        corpo?.message?.sender?.identifier ||
        corpo?.phone;

    // FILTRO 2: Se foi enviado por mim, ou não é texto (áudio/sticker/status), ignora
    if (isFromMe || !textoMensagem || !telefoneBruto || (tipoConteudo && tipoConteudo !== 'TEXT')) {
        return res.sendStatus(200);
    }

    // FILTRO 3: Se esse evento já foi processado (reenvio da Z-API), ignora
    const idEvento = req.get('x-webhook-delivery-id') || corpo?.message?._id;
    if (jaProcessei(idEvento)) {
        console.log(`↩️ Evento repetido ignorado: ${idEvento}`);
        return res.sendStatus(200);
    }

    const telefone = formatarNumeroBrasil(telefoneBruto);
    console.log(`📩 Mensagem legítima recebida de ${telefone}: "${textoMensagem}"`);

    // Responde 200 na hora (a Omni espera em até 5s) e processa em seguida.
    // Se der erro depois, ele aparece no log, sem provocar reenvio do evento.
    res.sendStatus(200);
    setImmediate(() => {
        responderNoWhatsApp(telefone, textoMensagem).catch((erro) => {
            console.error('❌ Erro ao responder no WhatsApp:', erro);
        });
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Robô online na porta ${PORT}!`);
});