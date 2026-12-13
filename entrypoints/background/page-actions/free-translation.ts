import { batchLimits } from '@/lib/page-actions/translation-queue';
import { isSimplifiedChinese, requiresChineseTarget, type FreeService } from '@/lib/page-actions/ball';

function valid(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw Error('failed');
  return value.trim();
}

class IncompleteBatch extends Error {}

function checkedList(value: unknown, size: number): string[] {
  if (!Array.isArray(value)) throw Error('failed');
  if (value.length !== size || value.some((v) => typeof v !== 'string' || !v.trim()))
    throw new IncompleteBatch('failed');
  return value.map(valid);
}

const json = (data: unknown, headers: Record<string, string> = {}): RequestInit => ({
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(data),
});

async function request(signal: AbortSignal | undefined, url: string, init: RequestInit) {
  const response = await fetch(url, {
    method: 'POST',
    ...init,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
  });
  if (!response.ok) throw Error([401, 403, 412, 429].includes(response.status) ? 'quota' : 'failed');
  return response.json();
}

async function translateList(service: FreeService, texts: string[], target: string, signal?: AbortSignal) {
  const size = texts.length;
  switch (service) {
    case 'google': {
      const params = new URLSearchParams({ client: 'gtx', sl: 'auto', tl: target, dt: 't' });
      const body = new URLSearchParams();
      for (const text of texts) body.append('q', text);
      const data = await request(signal, 'https://translate.googleapis.com/translate_a/t?' + params, { body });
      if (!Array.isArray(data)) throw Error('failed');
      return checkedList(data.map((item) => Array.isArray(item) ? item[0] : item), size);
    }
    case 'microsoft': {
      const to = isSimplifiedChinese(target) ? 'zh-Hans' : target === 'zh-TW' ? 'zh-Hant' : target;
      const params = new URLSearchParams({ to, isEnterpriseClient: 'false' });
      const data = await request(signal, 'https://edge.microsoft.com/translate/translatetext?' + params, json(texts));
      if (!Array.isArray(data)) throw Error('failed');
      return checkedList(data.map((item) => item?.translations?.[0]?.text), size);
    }
    case 'vivaldi': {
      const data = await request(signal, 'https://mimir.vivaldi.com/translate',
        json({ q: texts, source: 'en', target: 'zh-Hans' }));
      return checkedList(data?.translatedText, size);
    }
    default:
      return null;
  }
}

async function alibaba(text: string, signal?: AbortSignal) {
  const base = 'https://translate.alibaba.com/api/translate';
  const csrf = await request(signal, base + '/csrftoken', { method: 'GET' });
  if (csrf?.headerName !== 'X-XSRF-TOKEN_PROPERTY_ITEM' || !/^[\w-]{1,128}$/.test(valid(csrf.token)))
    throw Error('failed');
  const body = new FormData();
  const fields = { query: text, srcLang: 'en', tgtLang: 'zh', domain: 'general', _csrf: csrf.token };
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  const data = await request(signal, base + '/text', { headers: { 'X-XSRF-TOKEN_PROPERTY_ITEM': csrf.token }, body });
  if (data?.success !== true) throw Error('failed');
  return valid(data.data?.translateText);
}

async function translateSingle(service: FreeService, text: string, signal?: AbortSignal): Promise<string> {
  switch (service) {
    case 'volcengine': {
      const data = await request(signal, 'https://translate.volcengine.com/crx/translate/v1/',
        json({ source_language: 'en', target_language: 'zh', text }));
      return valid(data?.translation);
    }
    case 'youdao': {
      const params = new URLSearchParams({ q: text, from: 'en', to: 'zh-CHS', doctype: 'json', jsonversion: '4' });
      // 短语查询有时会返回无关词条。先核对原文，最多在同一服务规范标点补查一次。
      const lookup = async (query: string) => {
        params.set('q', query);
        const data = await request(signal, 'https://dict.youdao.com/jsonapi_s?' + params, { method: 'GET' });
        if (data?.input !== query) return;
        if (data.fanyi?.input === query) return data.fanyi.tran;
        const word = data.ec?.word;
        if (word?.['return-phrase']?.toLowerCase?.() === query.toLowerCase()) return word.trs?.[0]?.tran;
      };
      const first = await lookup(text);
      if (first) return valid(first);
      const punct = text.match(/[!?.]$/)?.[0];
      const query = punct ? text.slice(0, -1).trim() : text + '.';
      if (!query) throw Error('failed');
      const value = valid(await lookup(query));
      return punct && !/[。！？.!?]$/.test(value)
        ? value + (punct === '!' ? '！' : punct === '?' ? '？' : '。')
        : value;
    }
    case 'alibaba':
      return alibaba(text, signal);
    case 'so360': {
      const body = new URLSearchParams({ eng: '1', validate: '', ignore_trans: '0', query: text });
      const data = await request(signal, 'https://fanyi.so.com/index/search', { body, headers: { pro: 'fanyi' } });
      return valid(data?.data?.fanyi);
    }
    case 'iTranslate': {
      const data = await request(signal, 'https://web-api.itranslateapp.com/v3/texts/translate',
        json({ source: { dialect: 'en', text }, target: { dialect: 'zh-CN' } }));
      return valid(data?.target?.text);
    }
    case 'pons': {
      const data = await request(signal, 'https://api.pons.com/text-translation-web/v4/translate?locale=en',
        json({ impressionId: crypto.randomUUID(), sourceLanguage: 'en', targetLanguage: 'zh-cn', text }));
      return valid(data?.text);
    }
    case 'lara': {
      const data = await request(signal, 'https://webapi.laratranslate.com/translate/segmented',
        json({ q: text, source: 'en', target: 'zh-CN', source_hint: '', style: 'faithful',
          content_type: 'text/plain', adapt_to: [], glossaries: [], instructions: [] },
        { 'X-Lara-Client': 'Webapp' }));
      const parts = data?.content?.translations;
      if (data?.status !== 200 || !Array.isArray(parts)) throw Error('failed');
      return valid(parts.map((part) => valid(part?.translation)).join(''));
    }
    default:
      throw Error('unsupported');
  }
}

async function batchValues(service: FreeService, texts: string[], target: string, signal?: AbortSignal, depth = 0): Promise<string[]> {
  try {
    const result = await translateList(service, texts, target, signal);
    if (result) return result;
  } catch (error) {
    if (!(error instanceof IncompleteBatch) || texts.length < 2 || depth >= 2) throw error;
    const mid = Math.ceil(texts.length / 2);
    const left = await batchValues(service, texts.slice(0, mid), target, signal, depth + 1);
    return left.concat(await batchValues(service, texts.slice(mid), target, signal, depth + 1));
  }
  // 部分单文本接口能保留指定的编号。只在每个边界都准确保留时使用合并结果。
  const limits = batchLimits(service);
  const [prefix, suffix] = service === 'alibaba' ? ['[[CB', ']]']
    : service === 'pons' || service === 'lara' ? ['⟦', '⟧'] : ['84720', ''];
  if (texts.length > 1 && texts.length <= limits.slots && !texts.some(text => text.includes(prefix))) {
    const input = texts.map((text, i) => prefix + i + suffix + ' ' + text).join('\n');
    if (input.length <= 1000) {
      const raw = await translateSingle(service, input, signal);
      const chunks = raw.split(prefix);
      const values = chunks.slice(1).map((chunk, i) => {
        const id = i + suffix;
        return chunk.startsWith(id) ? chunk.slice(id.length).trim() : '';
      });
      if (chunks[0] === '' && values.length === texts.length && values.every(Boolean)) return values;
      // A line that lost its marker cannot inherit a neighbor's translation.
      const rows = raw.split(/\r?\n/);
      if (rows.length === texts.length) {
        const output: string[] = [];
        for (const [i, row] of rows.entries()) {
          const marker = prefix + i + suffix;
          const value = row.startsWith(marker) && row.slice(marker.length).trim();
          output.push(value && !value.includes(prefix) ? value : await translateSingle(service, texts[i], signal));
        }
        return output;
      }
      if (texts.length > 3 && depth < 2) {
        const mid = Math.ceil(texts.length / 2);
        const left = await batchValues(service, texts.slice(0, mid), target, signal, depth + 1);
        return left.concat(await batchValues(service, texts.slice(mid), target, signal, depth + 1));
      }
    }
  }
  const values: string[] = [];
  for (const text of texts) values.push(await translateSingle(service, text, signal));
  return values;
}

function splitLine(line: string, limit: number) {
  const parts: string[] = [];
  let remaining = line.trim();
  while (remaining.length > limit) {
    const prefix = remaining.slice(0, limit);
    const space = prefix.lastIndexOf(' ');
    const cut = space > limit / 2 ? space : /[\uD800-\uDBFF]$/.test(prefix) ? limit - 1 : limit;
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export async function translateFree(service: FreeService, text: string, target: string, signal?: AbortSignal) {
  if (requiresChineseTarget(service) && !isSimplifiedChinese(target)) throw Error('unsupported');
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) throw Error('failed');
  const limit = service === 'youdao' ? 500 : 1800;
  const slots = lines.flatMap((line, index) => splitLine(line, limit).map((part) => ({ index, part })));
  const translated = lines.map(() => '');
  // Reader maps inline nodes by line. Never infer their boundaries from translated punctuation.
  for (let start = 0; start < slots.length;) {
    let end = start + 1;
    let length = slots[start].part.length;
    while (end < slots.length && end - start < 32 && length + slots[end].part.length <= 1800)
      length += slots[end++].part.length;
    const batch = slots.slice(start, end);
    const values = await batchValues(service, batch.map((slot) => slot.part), target, signal);
    values.forEach((value, i) => {
      const index = batch[i].index;
      const separator = translated[index] && !isSimplifiedChinese(target) ? ' ' : '';
      translated[index] += separator + value.replace(/[\r\n]+/g, ' ');
    });
    start = end;
  }
  return translated.join('\n');
}
