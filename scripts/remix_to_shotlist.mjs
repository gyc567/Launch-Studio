/**
 * 二创剧本 → 出片分镜表（shotlist）。
 *
 * 为什么需要这一步：二创剧本给的是「四拍 + 每拍一句画面描述」，
 * 而出图需要的是「一串 2–4 秒的子镜，每镜一条能画出来的电影感提示词」。
 * 中间隔着一次 LLM 拆镜 —— 这一步决定成片像不像样，所以提示词写得很死：
 * 必须给景别、机位、光位、材质，不能只写「人物在刷牙」。
 *
 * 输出结构与 `samples/ai-sample/shotlist.json` 完全一致，
 * 因此 `gen_local_frames.py`（出图）与 `make_sample_from_frames.py`（装配）可以原样复用。
 */

import { callOllama, resolveConfig } from './trend-pipeline.mjs';

const BEAT_ROLES = ['立靶子', '假解决', '真问题', '落点'];

const BEAT_SLUG = {
  立靶子: 'setup',
  假解决: 'false_solution',
  真问题: 'real_problem',
  落点: 'landing',
};

const MOTION_BY_ROLE = {
  立靶子: '极缓慢向前推进（dolly in），营造压迫感',
  假解决: '轻微横向平移（truck right），带出思索感',
  真问题: '快速推近（push in）到主体，情绪紧绷',
  落点: '缓慢拉远（pull back），留出呼吸与品牌空间',
};

function asString(value, fallback = '') {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return fallback;
    }
  }
  return String(value);
}

function parseTimeRange(range, fallbackStart, fallbackEnd) {
  const match = asString(range).match(/(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)/);
  if (!match) return { start: fallbackStart, end: fallbackEnd };
  return { start: Number(match[1]), end: Number(match[2]) };
}

function formatSeconds(value) {
  return Number(value).toFixed(2);
}

/**
 * Split each beat into 2–4 second sub-shots.
 * One LLM call for the whole video keeps the run to a single round trip.
 */
async function expandBeatsIntoShots({ remix, analysis, product, config, targetShotSec, expanded }) {
  // 复用已拆好的子镜：重跑时 LLM 可能拆出不同镜数，帧就对不上了。
  if (Array.isArray(expanded) && expanded.length) {
    return expanded.map((shot) => ({
      beat: asString(shot?.beat),
      start: Number(shot?.start),
      end: Number(shot?.end),
      visual: asString(shot?.visual ?? shot?.scene),
      motion: asString(shot?.motion),
      voiceover: asString(shot?.voiceover),
    }));
  }
  const productName = asString(product?.name, '该商品');
  const audience = asString(product?.audience, '目标用户');
  const brand = asString(analysis?.product_pitch?.brand, productName);
  const category = asString(analysis?.video_meta?.category, '日用');
  const style = asString(config.style, '电影感实拍短剧，浅景深，真实材质，柔和自然光');

  const beats = Array.isArray(remix?.beats) ? remix.beats : [];
  const compact = beats.map((beat, index) => {
    const range = parseTimeRange(beat?.time_range, index * 7, index * 7 + 7);
    return {
      role: asString(beat?.role, BEAT_ROLES[index] || `第${index + 1}拍`),
      time_range: beat?.time_range,
      start: range.start,
      end: range.end,
      visual: asString(beat?.visual),
      voiceover: asString(beat?.voiceover),
      product_integration: asString(beat?.product_integration),
    };
  });

  const prompt = `你是分镜师。把下面这条带货短剧的「四拍」拆成可以直接拍摄/生成的**分镜表**。

【风格】
${style}

【商品】
品牌：${brand}
名称：${productName}
人群：${audience}
品类：${category}

【四拍（原始剧本）】
${JSON.stringify(compact, null, 2)}

【拆镜要求】
1. 每拍拆成若干子镜，**每个子镜时长 ${targetShotSec} 秒左右（2–4 秒）**，时间必须首尾相接、连续覆盖全片；
2. 每个子镜给出：
   - "visual"：画面描述，必须包含「景别 + 机位 + 主体动作 + 光位方向 + 材质细节」，能直接画出来；
     例如「特写，手持微晃，黄色膏体挤在刷毛上，右侧硬光打在膏体上，膏体有拉丝」；
   - "motion"：运镜（推近/拉远/横移/固定）；
   - "voiceover"：可选。若这一镜正好对应某句口播就原样抄那一句，否则留空字符串；
     台词以【四拍】里给出的为准，不要自己改写或新写台词；
3. 口播台词必须**原样保留**原剧本的措辞（可断句，不要改写、不要新增促销话术）；
4. 商品在「真问题」「落点」两拍必须清晰露出（画面里能看见产品本体）。

【输出要求】
只输出一个合法 JSON 对象，禁止 markdown 代码块与解释文字，简体中文：
{
  "shots": [
    {"beat": "立靶子", "start": 0.0, "end": 3.0, "visual": "...", "motion": "...", "voiceover": "..."},
    {"beat": "立靶子", "start": 3.0, "end": 6.0, "visual": "...", "motion": "...", "voiceover": "..."}
  ]
}
`;

  const raw = await callOllama({ config, model: config.visionModel, prompt });
  const parsed = parseJsonLoose(raw);
  const shots = Array.isArray(parsed?.shots) ? parsed.shots : [];
  if (!shots.length) throw new Error('remix_expand_empty: 分镜拆解没有返回任何镜头');
  return shots;
}

function parseJsonLoose(raw) {
  const text = asString(raw).trim();
  try {
    return JSON.parse(text);
  } catch {
    /* fall through */
  }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* fall through */
    }
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      /* fall through */
    }
  }
  throw new Error('remix_expand_invalid_json: 分镜拆解返回的不是合法 JSON');
}

/**
 * Turn a remix script into a shotlist the renderer can consume.
 */
export async function remixToShotlist({ remix, analysis, product, options = {} }) {
  const config = resolveConfig(options);
  const targetShotSec = Number(options.targetShotSec) || 3;
  const style = asString(
    options.style,
    asString(analysis?.video_meta?.category, '日用')
      ? '电影感实拍短剧，浅景深，真实材质，柔和自然光，竖屏构图安全区内人物居中'
      : '电影感实拍短剧',
  );

  const expanded = await expandBeatsIntoShots({
    remix, analysis, product, config, targetShotSec,
    expanded: options.expanded,
  });

  // 台词由**原剧本**按拍分配，不依赖模型回填 ——
  // 模型常把 voiceover 留空（它认为台词已知），而成片必须有声音。
  const beatVoiceovers = new Map();
  for (const beat of Array.isArray(remix?.beats) ? remix.beats : []) {
    const role = asString(beat?.role);
    const text = asString(beat?.voiceover);
    if (role && text && !beatVoiceovers.has(role)) beatVoiceovers.set(role, text);
  }
  const spokenForBeat = new Set();

  const shots = expanded
    .map((shot, index) => {
      const beat = asString(shot?.beat, '立靶子');
      const start = Number(shot?.start);
      const end = Number(shot?.end);
      const visual = asString(shot?.visual);
      if (!visual) return null;
      const safeStart = Number.isFinite(start) ? start : index * targetShotSec;
      const safeEnd = Number.isFinite(end) && end > safeStart ? end : safeStart + targetShotSec;
      return {
        id: `S${String(index + 1).padStart(2, '0')}`,
        // 必须是**数字**：渲染与配音代码拿它跟秒数比较（M7 样片里就是数字）。
        start: Number(safeStart.toFixed(2)),
        end: Number(safeEnd.toFixed(2)),
        beat: BEAT_SLUG[beat] || 'setup',
        beatLabel: beat,
        line: assignLine({ shot, beat, beatVoiceovers, spokenForBeat }),
        scene: visual,
        prompt: buildImagePrompt({ visual, style, beat, product, brand: asString(analysis?.product_pitch?.brand) }),
        motion: asString(shot?.motion) || MOTION_BY_ROLE[beat] || '极缓慢向前推进（dolly in）',
      };
    })
    .filter(Boolean);

  if (!shots.length) throw new Error('remix_expand_empty: 没有可用镜头');

  return {
    title: asString(remix?.title, '二创短片'),
    logline: asString(remix?.logline),
    aspect: '9:16',
    style,
    negative: asString(
      options.negative,
      '多手多指、乱码文字、logo、水印、畸形五官、塑料质感、重复人物、文字招牌',
    ),
    // character 必须是对象：出图脚本要读 character.lockShot（角色定义镜）。
    character: {
      id: 'remix-lead',
      desc: asString(
        options.character,
        '25–30 岁亚洲女性主角，干练日常造型，素颜感自然妆容，表情真实不夸张；道具按分镜出现',
      ),
      lockShot: null,
    },
    closing: remix?.closing,
    compliance_notes: Array.isArray(remix?.compliance_notes) ? remix.compliance_notes : [],
    shots,
  };
}

/**
 * Put the source script's line on the first sub-shot of each beat.
 * Every other sub-shot stays silent — the renderer reads `line` as the
 * narration for that shot, so an empty string means "no voice here".
 */
function assignLine({ shot, beat, beatVoiceovers, spokenForBeat }) {
  const fromModel = asString(shot?.voiceover);
  if (fromModel) return fromModel;
  const text = beatVoiceovers.get(beat);
  if (!text || spokenForBeat.has(beat)) return '';
  spokenForBeat.add(beat);
  return text;
}

function buildImagePrompt({ visual, style, beat, product, brand }) {
  const productName = asString(product?.name, '');
  const productHint = productName ? `，画面中出现「${productName}」的产品本体` : '';
  const roleHint = BEAT_ROLES.includes(beat) ? `，情绪落在「${beat}」` : '';
  return `${style}，${visual}${productHint}${roleHint}。电影级打光，真实皮肤与材质，构图适合竖屏 9:16，主体位于画面中上部安全区`;
}

/**
 * Convenience: build the shotlist without touching the network.
 * Used by tests and by the offline preview path.
 */
export function shotlistFromBeats({ remix, analysis, product, shotSeconds = 3 }) {
  const beats = Array.isArray(remix?.beats) ? remix.beats : [];
  const style = '电影感实拍短剧，浅景深，真实材质，柔和自然光';
  let cursor = 0;
  const shots = [];
  beats.forEach((beat, beatIndex) => {
    const range = parseTimeRange(beat?.time_range, cursor, cursor + shotSeconds);
    const duration = Math.max(shotSeconds, range.end - range.start);
    const count = Math.max(1, Math.round(duration / shotSeconds));
    const per = duration / count;
    for (let i = 0; i < count; i += 1) {
      const start = range.start + i * per;
      const end = start + per;
      shots.push({
        id: `S${String(shots.length + 1).padStart(2, '0')}`,
        start: Number(start.toFixed(2)),
        end: Number(end.toFixed(2)),
        beat: BEAT_SLUG[asString(beat?.role)] || 'setup',
        beatLabel: asString(beat?.role),
        line: i === 0 ? asString(beat?.voiceover) : '',
        scene: asString(beat?.visual),
        prompt: buildImagePrompt({
          visual: asString(beat?.visual),
          style,
          beat: asString(beat?.role),
          product,
          brand: asString(analysis?.product_pitch?.brand),
        }),
        motion: MOTION_BY_ROLE[asString(beat?.role)] || '极缓慢向前推进（dolly in）',
      });
    }
    cursor = range.end;
  });
  return {
    title: asString(remix?.title, '二创短片'),
    logline: asString(remix?.logline),
    aspect: '9:16',
    style,
    negative: '多手多指、乱码文字、logo、水印、畸形五官、塑料质感',
    character: { id: 'remix-lead', desc: '25–30 岁亚洲女性主角，干练日常造型，自然表情', lockShot: null },
    shots,
  };
}
