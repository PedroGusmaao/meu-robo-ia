import express from 'express';
import dotenv from 'dotenv';
import OpenAI from 'openai';
import cors from 'cors';

dotenv.config();

const app = express();
app.use(express.json());
app.use(cors());
app.use(express.static('public'));

// Configuramos o cliente da OpenAI apontando para os servidores da Groq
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

2. Responda em no máximo 2 ou 3 frases curtas. Mensagens longas são ignoradas pelos clientes.

3. INFORMAÇÕES OFICIAIS:
   - Horário: Segunda a Sexta, das 08h às 18h. Sábados das 08h às 12h. Não abrimos aos domingos.
   - Endereço: Av. Paulista, 1000 - Sala 42.
   - Serviços: Limpeza (R$ 150), Clareamento (R$ 600) e Avaliação Geral (Gratuita).

4. SE NÃO SOUBER A RESPOSTA: Diga que não tem essa informação e peça para aguardar um atendente humano. NUNCA invente preços ou serviços.

5. Se o cliente quiser agendar, peça: Nome completo e o melhor dia/horário.
`;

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

    // Usamos o modelo ultra-rápido e gratuito da Meta hospedado na Groq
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

const PORT = process.env.PORT || 3000;
// Rota que vai receber as mensagens vindas da API de WhatsApp
app.post('/webhook/whatsapp', async (req, res) => {
    try {
        // Padrão de dados das APIs de mercado (ex: Evolution API)
        const telefone = req.body?.data?.key?.remoteJid || req.body?.phone;
        const textoMensagem = req.body?.data?.message?.conversation || req.body?.text?.message;
        const isFromMe = req.body?.data?.key?.fromMe;

        // Se for mensagem enviada por nós mesmos ou áudio/imagem vazia, ignora
        if (!telefone || !textoMensagem || isFromMe) {
            return res.sendStatus(200);
        }

        console.log(`[Mensagem recebida do WhatsApp] ${telefone}: ${textoMensagem}`);

        // Usa o próprio número do WhatsApp como ID único da sessão
        const respostaIA = await processarIA(telefone, textoMensagem);

        console.log(`[Resposta gerada pela IA]: ${respostaIA}`);

        /* 
          AQUI VOCÊ ENVIA DE VOLTA PARA O WHATSAPP:
          Exemplo se usar Evolution API:
          await fetch(`https://sua-api.com/message/sendText/sua-instancia`, {
            method: 'POST',
            headers: { 'apikey': 'SUA_CHAVE_API_WHATSAPP', 'Content-Type': 'application/json' },
            body: JSON.stringify({ number: telefone, text: respostaIA })
          });
        */

        return res.sendStatus(200);
    } catch (error) {
        console.error('Erro no Webhook:', error);
        return res.sendStatus(500);
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Robô online na porta ${PORT}!`);
});