import type { Model, OpenAICompletionsCompat } from '@earendil-works/pi-ai';

type ChatModel = Model<'openai-completions'>;
type Levels = NonNullable<ChatModel['thinkingLevelMap']>;
interface ThinkingProfile {
  levels: Levels;
  compat: Partial<OpenAICompletionsCompat>;
  defaultMaxTokens?: number;
  samplingParams?: ChatModel['samplingParams'];
  samplingParamsByThinkingLevel?: ChatModel['samplingParamsByThinkingLevel'];
}

export const GLM_53_LEVELS = {
  off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max',
} as const;
const STANDARD = { xhigh: 'xhigh', max: null } as const;
const OFF_LOW_HIGH_MAX = { ...GLM_53_LEVELS, off: 'none' } as const;
const OFF_HIGH = { minimal: null, low: null, medium: null } as const;
const MAX_ONLY = { off: null, minimal: null, low: null, medium: null, high: null, max: 'max' } as const;

function effort(levels: Levels): ThinkingProfile {
  return { levels, compat: { thinkingFormat: 'qwen', supportsReasoningEffort: true } };
}

const toggle: ThinkingProfile = { levels: OFF_HIGH, compat: { thinkingFormat: 'qwen', supportsReasoningEffort: false } };
const fixedThinking: ThinkingProfile = { levels: { ...OFF_HIGH, off: null }, compat: { supportsReasoningEffort: false } };
const budget: ThinkingProfile = {
  levels: {},
  compat: { thinkingFormat: 'qwen', supportsReasoningEffort: false, thinkingTokenBudgetField: 'thinking_budget' },
  // The SDK needs an output ceiling to reserve room for the answer before sending a thinking budget.
  defaultMaxTokens: 16_384,
};

function isCompatibleDashScope(baseUrl: string): boolean {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return false; }
  const { hostname, pathname, protocol } = url;
  return protocol === 'https:' && /^\/compatible-mode\/v1\/?$/.test(pathname) &&
    (hostname === 'dashscope.aliyuncs.com' || hostname === 'dashscope-intl.aliyuncs.com' ||
      hostname.endsWith('.dashscope.aliyuncs.com') || hostname.endsWith('.maas.aliyuncs.com'));
}

/** Model Studio Chat Completions contracts. A listed model may still require service activation. */
export function dashScopeThinkingProfile(baseUrl: string, modelId: string): ThinkingProfile | undefined {
  if (!isCompatibleDashScope(baseUrl)) return undefined;
  const id = modelId.toLowerCase();

  if (/^(?:glm-5\.3(?:-prime)?|zhipu\/glm-5\.3(?:-flashx?)?)$/.test(id)) return effort(GLM_53_LEVELS);
  if (id === 'zhipu/glm-5.4') return { levels: GLM_53_LEVELS, compat: { supportsReasoningEffort: true } };
  if (/^glm-5\.2(?:-fast-preview)?$/.test(id)) return effort({ ...STANDARD, max: 'max' });
  if (/^glm-5(?:\.1)?$/.test(id)) return effort(STANDARD);
  if (/^zhipu\/glm-5(?:\.[12])?$/.test(id)) return toggle;

  if (/^(?:vanchin\/)?deepseek-v4(?:\.1)?-(?:pro|flash)(?:-\d{4})?$/.test(id)) {
    return effort(id === 'deepseek-v4-pro'
      ? { ...OFF_LOW_HIGH_MAX, low: null }
      : OFF_LOW_HIGH_MAX);
  }
  if (/^(?:siliconflow|vanchin)\/deepseek-v3\.[12](?:-terminus)?$/.test(id) ||
      /^deepseek-v3\.[12](?:-exp|-terminus)?$/.test(id)) return toggle;
  if (/^(?:(?:siliconflow|vanchin)\/)?deepseek-r1(?:-\d{4}|-distill-[\w.-]+)?$/.test(id) ||
      id === 'vanchin/deepseek-v3.2-think') return fixedThinking;

  if (id === 'kimi-k3.1-pro') return effort({ minimal: null, max: 'max' });
  if (id === 'kimi-k3') return effort(OFF_LOW_HIGH_MAX);
  if (/^kimi\/kimi-k3(?:\.1-pro(?:-highspeed)?)?$/.test(id)) return effort(MAX_ONLY);
  if (/^(?:kimi\/)?kimi-k2\.7-code(?:-highspeed)?$/.test(id)) return effort({ ...STANDARD, off: null });
  if (/^(?:kimi\/)?kimi-k2\.[56]$/.test(id)) return effort(STANDARD);

  if (/^stepfun\/step-5(?:-preview)?$/.test(id)) {
    return {
      levels: { ...GLM_53_LEVELS, medium: 'medium', max: null },
      compat: { supportsReasoningEffort: true, requiresReasoningContentOnAssistantMessages: true },
    };
  }
  if (id === 'antdigital/ling-3.1-flash') return {
    ...toggle,
    levels: { ...OFF_HIGH, xhigh: null, max: null },
  };

  if (id === 'minimax-m2.5') return effort({ ...STANDARD, off: null, minimal: 'minimum' });
  if (id === 'minimax/minimax-m3.1-flash') {
    return {
      levels: { off: null, minimal: null, xhigh: 'xhigh', max: 'max' },
      compat: { thinkingFormat: 'openai', supportsReasoningEffort: true },
      samplingParams: { thinking: { type: 'adaptive' }, reasoning_split: true },
    };
  }
  if (id === 'minimax/minimax-m3') {
    return {
      levels: OFF_HIGH,
      compat: { thinkingFormat: 'openai', supportsReasoningEffort: false },
      samplingParams: { reasoning_split: true },
      samplingParamsByThinkingLevel: { off: { thinking: { type: 'disabled' } }, high: { thinking: { type: 'adaptive' } } },
    };
  }
  if (/^minimax\/minimax-m2\.[157]$/.test(id)) return fixedThinking;
  if (/^mindlab\/macaron-(?:v1-tall|v1\.1-(?:coding-)?venti(?:-pro)?)$/.test(id)) {
    return effort({ minimal: null, xhigh: 'xhigh', max: 'max' });
  }

  if (/^qwen4-max(?:-preview)?$/.test(id)) return effort({ minimal: null, medium: null, xhigh: 'xhigh' });
  if (/^qwen3-omni-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(id)) return toggle;
  if (/^qwen3\.8-(?:max(?:-0902)?|flash|2\.4t-a95b|27b|omni-flash)$/.test(id)) {
    return effort({ minimal: null, high: null, xhigh: 'xhigh' });
  }
  if (/^qwen3\.[567]-(?:max|plus|flash|27b|35b-a3b|122b-a10b|397b-a17b)(?:-\d{4}-\d{2}-\d{2})?$/.test(id) ||
      /^qwen3-vl-(?:plus|flash)(?:-\d{4}-\d{2}-\d{2})?$/.test(id)) return effort(STANDARD);
  if (/^qwen-(?:plus(?:-latest|-2025-(?:04-28|07-14|11-05|12-01))?|flash(?:-2025-07-28)?)$/.test(id) ||
      /^qwen3-(?:\d+(?:\.\d+)?b)(?:-a\d+b)?$/.test(id)) return budget;
}
