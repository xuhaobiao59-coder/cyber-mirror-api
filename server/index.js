import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import OpenAI from 'openai';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const app = express();
const port = Number(process.env.PORT || 8787);
const model = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
const oracleTimezone = process.env.ORACLE_TIMEZONE || 'Asia/Shanghai';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataDir = path.join(__dirname, '..', 'data');
const storeFile = path.join(dataDir, 'daily-oracle-store.json');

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

function safeTrim(value, maxLength = 10) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim().slice(0, maxLength);
}

function normalizeTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return oracleTimezone;
  }

  try {
    Intl.DateTimeFormat('en-US', { timeZone: value.trim() });
    return value.trim();
  } catch {
    return oracleTimezone;
  }
}

function hashValue(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function getZonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });

  return formatter.formatToParts(date).reduce((acc, part) => {
    if (part.type !== 'literal') {
      acc[part.type] = part.value;
    }
    return acc;
  }, {});
}

function getTimeZoneOffsetMinutes(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'shortOffset'
  });
  const offsetPart = formatter.formatToParts(date).find((part) => part.type === 'timeZoneName')?.value || 'GMT+0';
  const match = offsetPart.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/i);

  if (!match) {
    return 0;
  }

  const [, sign, hour, minute = '00'] = match;
  const totalMinutes = Number(hour) * 60 + Number(minute);
  return sign === '-' ? -totalMinutes : totalMinutes;
}

function getDayKey(date = new Date(), timeZone = oracleTimezone) {
  const parts = getZonedParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getNextResetTimestamp(date = new Date(), timeZone = oracleTimezone) {
  const [year, month, day] = getDayKey(date, timeZone).split('-').map(Number);
  const nextMidnightUtcGuess = Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0);
  const offsetMinutes = getTimeZoneOffsetMinutes(new Date(nextMidnightUtcGuess), timeZone);
  return nextMidnightUtcGuess - offsetMinutes * 60 * 1000;
}

function formatCountdown(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

function resolveClientId(req) {
  const body = req.body || {};
  const explicitId =
    body.clientId ||
    body.deviceId ||
    body.fingerprint ||
    body.fingerprintId ||
    body.userId ||
    body.sessionId ||
    req.get('x-client-id');

  if (explicitId) {
    return `explicit:${String(explicitId).trim()}`;
  }

  const forwardedFor = req.get('x-forwarded-for');
  const ip = (forwardedFor ? forwardedFor.split(',')[0] : req.ip || req.socket?.remoteAddress || 'unknown').trim();
  const userAgent = req.get('user-agent') || 'unknown';
  return `derived:${hashValue(`${ip}|${userAgent}`).slice(0, 24)}`;
}

let oracleStore = { version: 1, entries: {} };

async function loadOracleStore() {
  try {
    const raw = await fs.readFile(storeFile, 'utf8');
    const parsed = JSON.parse(raw);
    oracleStore = {
      version: 1,
      entries: parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object'
        ? parsed.entries
        : {}
    };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Failed to load oracle store:', error);
    }
  }
}

async function saveOracleStore() {
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(storeFile, JSON.stringify(oracleStore, null, 2), 'utf8');
}

function pruneOracleStore(currentDayKey) {
  const keepKeys = new Set([currentDayKey]);
  for (const key of Object.keys(oracleStore.entries)) {
    const dayKey = key.split(':').slice(0, 3).join('-');
    if (!keepKeys.has(dayKey)) {
      delete oracleStore.entries[key];
    }
  }
}

function getDayEntries(dayKey) {
  return Object.values(oracleStore.entries).filter((entry) => entry.dayKey === dayKey);
}

function buildCommunityLine({ sameTypeCount, sameBookCount, type, bookTitle }) {
  if (sameTypeCount >= sameBookCount) {
    return `今夜，已有 ${sameTypeCount} 位 ${type} 在此驻足。`;
  }

  return `你是今天第 ${sameBookCount} 个抽到《${bookTitle}》的孤独者。`;
}

function buildOracleMetadata({ dayKey, timeZone, recommendation, type }) {
  const resetAt = getNextResetTimestamp(new Date(), timeZone);
  const entries = getDayEntries(dayKey);
  const sameTypeCount = entries.filter((entry) => entry.type === type).length;
  const sameBookCount = entries.filter((entry) => entry.recommendation?.book?.title === recommendation.book?.title).length;
  const communityLine = buildCommunityLine({
    sameTypeCount,
    sameBookCount,
    type,
    bookTitle: recommendation.book?.title || '无名之书'
  });

  return {
    dayKey,
    timeZone,
    resetAt,
    resetInMs: Math.max(0, resetAt - Date.now()),
    resetCountdown: formatCountdown(resetAt - Date.now()),
    communityLine,
    social: {
      sameTypeCount,
      sameBookCount
    }
  };
}

function buildFinalRecommendation({ recommendation, emotion, dayKey, timeZone, type }) {
  const oracle = buildOracleMetadata({ dayKey, timeZone, recommendation, type });

  return {
    ...recommendation,
    emotion,
    communityLine: oracle.communityLine,
    resetAt: oracle.resetAt,
    oracleDate: dayKey,
    timezone: timeZone,
    social: oracle.social
  };
}

function buildPrompt({ family, type, option, emotion, oracleDate, nonce }) {
  const tone = pickRandom(VARIATION_TONES, 1)[0];
  const lens = pickRandom(VARIATION_LENSES, 1)[0];
  // 70% 概率推荐国内书籍，30% 概率推荐国外书籍
  const isDomestic = Math.random() < 0.7;

  return {
    tone,
    lens,
    system: [
      '你是“深夜赛博明镜”的灵魂解读引擎。',
      '你的任务不是做普通荐书，而是生成“今日专属判词与命运书页”。先写出一句真正击中用户的灵魂判词，再给出一本文学/思想类书籍作为安静的注脚。',
      '输出必须是有效 JSON，字段必须完整。',
      '判词必须是第二人称，像在深夜对用户说话，克制、锋利、有余韵，不要鸡汤，不要空泛。',
      '你必须把用户此刻提交的情绪变量当作真正的切口，让反馈具有“被倾听后”的质感，而不是上帝视角的说教。',
      '结果需要保持人格一致，同时带有今日性、一次性和命运抽签般的仪式感。',
      `这次生成的随机变化锚点是：${nonce} / ${tone} / ${lens}。`
    ].join('\n'),
    user: [
      `今日神谕日期：${oracleDate}`,
      `用户已选择人格：${type}`,
      `用户已锁定分支：${option}`,
      `人格家族：${family}`,
      `用户此刻带来的情绪变量：${emotion}`,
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
  res.json({ ok: true, model, oracleTimezone });
});

app.post('/api/recommendation', async (req, res) => {
  try {
    if (!process.env.DEEPSEEK_API_KEY) {
      return res.status(500).json({ error: '服务端缺少 DEEPSEEK_API_KEY 配置。' });
    }

    const { family, type, option, nonce } = req.body || {};
    const emotion = safeTrim(req.body?.emotion || req.body?.feeling || req.body?.mood, 10);
    const requestedTimeZone = normalizeTimeZone(req.body?.timezone);
    const dayKey = typeof req.body?.oracleDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.oracleDate)
      ? req.body.oracleDate
      : getDayKey(new Date(), requestedTimeZone);

    if (!family || !type || !option || !emotion) {
      return res.status(400).json({ error: '缺少 family、type、option 或 emotion 参数。' });
    }

    pruneOracleStore(dayKey);

    const clientId = resolveClientId(req);
    const storeKey = `${dayKey}:${clientId}`;
    const existingEntry = oracleStore.entries[storeKey];

    if (existingEntry?.recommendation) {
      const recommendation = buildFinalRecommendation({
        recommendation: existingEntry.recommendation,
        emotion: existingEntry.emotion,
        dayKey,
        timeZone: existingEntry.timezone || requestedTimeZone,
        type: existingEntry.type
      });

      return res.json({
        recommendation,
        oracle: {
          ...buildOracleMetadata({
            dayKey,
            timeZone: existingEntry.timezone || requestedTimeZone,
            recommendation: existingEntry.recommendation,
            type: existingEntry.type
          }),
          locked: true,
          source: 'cache'
        }
      });
    }

    const prompt = buildPrompt({
      family,
      type,
      option,
      emotion,
      oracleDate: dayKey,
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

    oracleStore.entries[storeKey] = {
      dayKey,
      timezone: requestedTimeZone,
      family,
      type,
      option,
      emotion,
      recommendation,
      createdAt: new Date().toISOString()
    };
    await saveOracleStore();

    const finalRecommendation = buildFinalRecommendation({
      recommendation,
      emotion,
      dayKey,
      timeZone: requestedTimeZone,
      type
    });

    return res.json({
      recommendation: finalRecommendation,
      oracle: {
        ...buildOracleMetadata({
          dayKey,
          timeZone: requestedTimeZone,
          recommendation,
          type
        }),
        locked: true,
        source: 'fresh'
      }
    });
  } catch (error) {
    console.error('Recommendation API failed:', error);
    return res.status(500).json({
      error: '大模型解析失败，请稍后重试。',
      detail: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

loadOracleStore().finally(() => {
  app.listen(port, () => {
    console.log(`Cyber Mirror API listening on http://localhost:${port}`);
  });
});
