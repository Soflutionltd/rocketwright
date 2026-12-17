import type { Page } from 'playwright-core';
import { agentRanJs, pageBrowser } from './engine.js';
import { fillCode } from './login.js';
import { remember } from './secrets.js';

interface CourlyRequest {
  tab: string;
  from: string;
  courlyAccount: string;
  site?: string;
  pattern?: string;
  field?: string;
  submit?: boolean;
}

const refused = 'No approved Courly sign-in matches this tab and account. Nothing was typed.';

export function checkCourlyLogin(url: string, request: CourlyRequest, metadata?: Record<string, unknown>): { code: string; expires: number } {
  const target = new URL(url);
  const proof = metadata?.['com.soflution.mcphub/courly-login'] as Record<string, unknown> | undefined;
  if (target.origin !== 'https://openrouter.ai' || target.username || target.password ||
      request.from !== 'notifications@openrouter.ai' || request.site !== undefined || request.pattern !== undefined ||
      !proof || proof.tab !== request.tab || proof.account !== request.courlyAccount ||
      typeof proof.expires !== 'number' || !Number.isSafeInteger(proof.expires) || proof.expires <= Date.now() || proof.expires > Date.now() + 60_000 ||
      typeof proof.value !== 'string' || !/^\d{6}$/.test(proof.value)) throw new Error(refused);
  return { code: proof.value, expires: proof.expires };
}

export async function confirmCourlyLogin(page: Page, request: CourlyRequest, metadata?: Record<string, unknown>): Promise<string> {
  const browser = pageBrowser(page);
  if (!browser.viaExtension || browser.browser !== 'chrome-soflution' || agentRanJs(page)) throw new Error(refused);
  const { code, expires } = checkCourlyLogin(page.url(), request, metadata);
  remember(code, 60 * 60_000);
  // No snapshot, message content or browser error may cross this boundary.
  try {
    const done = await fillCode(page, code, { item: 'Courly (OpenRouter)', field: request.field, submit: request.submit, trustedForm: { origin: 'https://openrouter.ai', expires } });
    return done.submitted ? 'Approved sign-in code entered and submitted.' : 'Approved sign-in code entered. Submission was not requested or allowed.';
  } catch {
    throw new Error('Courly sign-in could not be confirmed. Check the original tab before retrying.');
  }
}
