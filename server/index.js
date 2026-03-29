import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import OpenAI from 'openai';

const app = express();
const port = Number(process.env.PORT || 8787);
const model = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

// CORS 配置，允许特定前端域名或所有域名访问
const corsOptions = {
  origin: process.env.FRONTEND_URL || '*', // 生产环境建议替换为你实际的前端域名，如 'https://your-frontend-domain.com'
  optionsSuccessStatus: 200 // 一些遗留浏览器 (IE11, various SmartTVs) 在 204 上会阻塞
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));

const VARIATION_TONES = [
  '偏冷静审判',
  '偏温柔刺痛',
  '偏宿命感',
  '偏克制诗性',
  '偏深夜独白'
];

const VARIATION_LENSES = [
  '从恐惧切入',
  '从渴望切入',
  '从自我保护切入',
  '从现实压迫切入',
  '从理想坍塌切入'
];

function pickRandom(list, count) {
  const pool = [...list];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count);
}

function buildPrompt({ family, type, option, nonce }) {
  const tone = pickRandom(VARIATION_TONES, 1)[0];
  const lens = pickRandom(VARIATION_LENSES, 1)[0];
  // 70% 概率推荐国内书籍，30% 概率推荐国外书籍
  const isDomestic = Math.random() < 0.7;

  return {
    tone,
    lens,
    system: [
      '你是“深夜赛博明镜”的灵魂解读引擎。',
      '你的任务不是做普通荐书，而是先写出一句真正击中用户的灵魂判词，再给出一本文学/思想类书籍作为安静的注脚。',
      '输出必须是有效 JSON，字段必须完整。',
      '判词必须是第二人称，像在深夜对用户说话，克制、锋利、有余韵，不要鸡汤，不要空泛。',
      '结果需要保持人格一致，但每次都允许有细微变化。',
      `这次生成的随机变化锚点是：${nonce} / ${tone} / ${lens}。`
    ].join('\n'),
    user: [
      `用户已选择人格：${type}`,
      `用户已锁定分支：${option}`,
      `人格家族：${family}`,
      `【关键指令】本次推荐的书籍，必须严格是【${isDomestic ? '国内（中国）' : '国外'}】作家的作品。请不要使用烂大街的口水书，请根据用户的人格特点，自行挑选一本最契合的该地域优秀文学或思想类书籍。`,
      '请返回：',
      '1. verdict：一句最核心的灵魂判词，长度控制在 30-60 个中文字符。',
      '2. processingLines：4 句处理中可显示的短句，每句 12-28 个中文字符。',
      '3. book.title / author：你选中的书名和作者。',
      '4. book.coverLabel / coverAccent：为该书生成视觉设定。coverLabel 为2-3个全大写英文单词（如 INNER PILGRIMAGE），coverAccent 为莫兰迪色系的十六进制颜色（如 #bacbb8）。',
      '5. book.blurb：说明为什么这本书适合当前人格与分支，80-140 个中文字符。',
      '6. book.quote：输出一句适合海报展示的该书原著语录，尽量简短有力。'
    ].join('\n')
  };
}

const responseSchema = {
  name: 'cyber_mirror_recommendation',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      verdict: { type: 'string' },
      processingLines: {
        type: 'array',
        items: { type: 'string' },
        minItems: 4,
        maxItems: 4
      },
      book: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          author: { type: 'string' },
          coverLabel: { type: 'string' },
          coverAccent: { type: 'string' },
          blurb: { type: 'string' },
          quote: { type: 'string' }
        },
        required: ['title', 'author', 'coverLabel', 'coverAccent', 'blurb', 'quote']
      }
    },
    required: ['verdict', 'processingLines', 'book']
  }
};

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, model });
});

app.post('/api/recommendation', async (req, res) => {
  try {
    if (!process.env.DEEPSEEK_API_KEY) {
      return res.status(500).json({ error: '服务端缺少 DEEPSEEK_API_KEY 配置。' });
    }

    const { family, type, option, nonce } = req.body || {};

    if (!family || !type || !option) {
      return res.status(400).json({ error: '缺少 family、type 或 option 参数。' });
    }

    const prompt = buildPrompt({
      family,
      type,
      option,
      nonce: nonce || `${Date.now()}-${Math.random().toString(16).slice(2)}`
    });

    const client = new OpenAI({ 
      apiKey: process.env.DEEPSEEK_API_KEY, 
      baseURL: 'https://api.deepseek.com' 
    });
    
    const response = await client.chat.completions.create({
      model: model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user }
      ],
      response_format: { type: 'json_object' },
    });

    const text = response.choices[0].message.content || '';
    const jsonStr = text.replace(/^```json\n?/, '').replace(/```\n?$/, '').trim();
    const recommendation = JSON.parse(jsonStr);
    return res.json({ recommendation });
  } catch (error) {
    console.error('Recommendation API failed:', error);
    return res.status(500).json({
      error: '大模型解析失败，请稍后重试。',
      detail: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

app.listen(port, () => {
  console.log(`Cyber Mirror API listening on http://localhost:${port}`);
});
