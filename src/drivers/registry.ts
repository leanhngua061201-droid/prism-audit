import type { EndpointSpec, UpstreamDriver, WireDialect } from '../types';
import { isSimLabActive } from '../core/settings';
import { inferDeclaredFamily } from './base';
import { OpenAIChatDriver } from './openai-chat';
import { OpenAIResponsesDriver } from './openai-responses';
import { AnthropicDriver } from './anthropic';
import { GeminiDriver } from './gemini';
import { SimLabDriver } from './mock-lab';

export function resolveWireDialect(spec: EndpointSpec): WireDialect {
  if (spec.dialect && spec.dialect !== 'auto') {
    return spec.dialect;
  }
  const url = spec.baseUrl.toLowerCase();
  if (url.includes('/responses')) return 'openai-responses';
  if (url.includes('api.anthropic.com') || url.endsWith('/messages')) return 'anthropic';
  if (url.includes('generativelanguage.googleapis.com') || url.includes('/v1beta')) return 'gemini';

  const fam = inferDeclaredFamily(spec.model);
  if (fam === 'anthropic' && url.includes('anthropic')) return 'anthropic';
  if (fam === 'gemini' && (url.includes('google') || spec.apiKey.startsWith('AIza'))) return 'gemini';
  return 'openai-chat';
}

export function createDriver(spec: EndpointSpec): { driver: UpstreamDriver; dialect: WireDialect } {
  const dialect = resolveWireDialect(spec);
  if (spec.baseUrl.startsWith('sim://')) {
    if (!isSimLabActive()) {
      throw new Error('模拟实验室端点 sim:// 仅在 PRISM_SIM_LAB=1 模式下启用');
    }
    return { driver: new SimLabDriver(spec, dialect), dialect };
  }
  switch (dialect) {
    case 'openai-responses':
      return { driver: new OpenAIResponsesDriver(spec), dialect };
    case 'anthropic':
      return { driver: new AnthropicDriver(spec), dialect };
    case 'gemini':
      return { driver: new GeminiDriver(spec), dialect };
    case 'openai-chat':
    default:
      return { driver: new OpenAIChatDriver(spec), dialect };
  }
}
