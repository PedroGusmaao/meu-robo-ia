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

app.post('/webhook/whatsapp', async (req, res) => {
    try {
        const corpo = req.body;

        // FILTRO 1: Detecta e barra grupos do WhatsApp imediatamente
        const isGroup =
            corpo?.isGroup ||
            corpo?.message?.chat_lid?.includes('@g.us') ||
            corpo?.phone?.includes('-');

        if (isGroup) {
            // Descarta mensagens de grupo sem processar nada
            return res.sendStatus(200);
        }

        const isFromMe =
            corpo?.message?.metadata?.from_me ??
            corpo?.fromMe ??
            false;

        const textoMensagem =
            corpo?.message?.contents?.[0]?.message ||
            corpo?.text?.message;

        const telefoneBruto =
            corpo?.message?.sender?.identifier ||
            corpo?.phone;

        // FILTRO 2: Se foi enviado por mim, ou não tem texto real (áudio/sticker/status), ignora
        if (isFromMe || !textoMensagem || !telefoneBruto) {
            return res.sendStatus(200);
        }

        const telefone = formatarNumeroBrasil(telefoneBruto);

        console.log(`📩 Mensagem legítima recebida de ${telefone}: "${textoMensagem}"`);

        // 1. Processa a IA
        const respostaIA = await processarIA(telefone, textoMensagem);
        console.log(`🤖 IA respondeu para ${telefone}: "${respostaIA}"`);

        // 2. Disparo via Omni Z-API
        const channelId = process.env.ZAPI_CHANNEL_ID;
        const apiKey = process.env.ZAPI_API_KEY;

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

        const statusEnvio = await envio.json();
        console.log('✅ Retorno da API de envio:', statusEnvio);

        return res.sendStatus(200);
    } catch (erro) {
        console.error('❌ Erro no webhook do WhatsApp:', erro);
        return res.sendStatus(500);
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Robô online na porta ${PORT}!`);
});