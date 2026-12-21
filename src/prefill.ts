import { z } from 'zod';
import { agentRanJs, getTab, humanStepIn } from './engine.js';
import { stepOfFrameUrl } from './human-step.js';

export const prefillSchema = {
  tab: z.string().regex(/^t\d+$/),
  origin: z.string().startsWith('https://'),
  fields: z.array(z.strictObject({
    ref: z.string().regex(/^e\d{1,9}$/),
    value: z.string().trim().min(1).max(256).refine(value => !/\p{Cc}/u.test(value)),
  })).min(1).max(32),
};
type Prefill = { [Key in keyof typeof prefillSchema]: z.infer<typeof prefillSchema[Key]> };

// All checks and writes share a single document. Page event handlers can change
// later fields, so recheck each identity immediately before setting its value.
export function fillContactFields({ origin, fields }: Pick<Prefill, 'origin' | 'fields'>) {
  if (location.origin !== origin || location.protocol !== 'https:' || window.top !== window) {
    throw new Error('The active page does not match the requested HTTPS origin.');
  }
  if (new Set(fields.map(field => field.ref)).size !== fields.length) throw new Error('Duplicate field.');
  const resolve = ({ ref, value }: Prefill['fields'][number]) => {
    const matches = document.querySelectorAll(`[data-fl="${ref}"]`);
    const field = matches[0];
    const reject = (reason: string) => new Error(`Ref ${ref} is not an available ordinary contact field (${reason}). Check the form before continuing.`);
    if (matches.length !== 1 || !(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)
        || field.matches(':disabled') || field.closest('[hidden],[inert],[aria-hidden="true"]')
        || !field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        || !field.getClientRects().length) throw reject('not uniquely visible and enabled');
    const hints = [field.name, field.id, field.autocomplete, field.getAttribute('aria-label'),
      field.getAttribute('placeholder'), field.title, field.getAttribute('aria-describedby'),
      ...(field.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => document.getElementById(id)?.textContent),
      ...Array.from(field.labels ?? [], label => label.textContent)].filter(Boolean).join(' ');
    const words = hints.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_\s]+/g, ' ').trim().toLowerCase();
    // International phone controls can share a label with the dialing prefix.
    const codeHints = field.type === 'tel'
      ? words.replace(/(?:\b|(?<=\d))(?:intl\.?|international) code(?= phone number\b)/g, '')
      : words;
    if (/captcha|challenge|verif|security|password|passcode|onetime|otp/i.test(hints.replace(/[-_\s]/g, ''))
        || /pin\b|token|payment|credit|card|cvc|cvv|bank|3ds|authentic|characters in|human|robot|answer|puzzle|sms|secret|\bcc /.test(words)) throw reject('protected field');
    if (/\bcode\b/.test(codeHints.replace(/\b(postal|zip|country|dial|area|region) code\b/g, ''))) throw reject('unrecognized code label');
    if (field instanceof HTMLSelectElement) {
      if (field.multiple || !/\b(country|province|region|state|dial|area)\b/.test(words)) throw reject('unsupported selection');
      const options = Array.from(field.options).filter(option => !option.matches(':disabled') && option.value &&
        (option.value === value || option.label.trim() === value));
      if (options.length !== 1) throw new Error(`Choose a unique available option for ${ref}.`);
      return { field, next: options[0]!.value };
    }
    if (!['text', 'tel', 'email'].includes(field.type) || field.readOnly) throw reject('input type or read-only');
    let next = value;
    if (field.value && field.value !== value) {
      // Some address forms delete accented letters instead of folding them.
      // Only repair that exact loss on a repeated request for the same address.
      const folded = value.normalize('NFD').replace(/\p{M}/gu, '');
      const stripped = value.replace(/[\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u00ff]/g, '');
      if (field.type !== 'text' || !/\b(street|town|city)\b/.test(words)
          || field.value !== stripped || folded === value || !/^[ -~]+$/.test(folded)) {
        throw reject('already filled');
      }
      next = folded;
    }
    if (!/\b(organization|company|legal entity|given name|first name|last name|family name|full name|street|address|town|city|postal|zip|e ?mail|phone|telephone|tel)\b/.test(words)) throw reject('unknown label');
    if (field.maxLength >= 0 && value.length > field.maxLength) throw reject('length limit');
    return { field, next };
  };
  const targets = fields.map(resolve);
  // Site handlers may request submission as a side effect of a change event.
  let attempted = false;
  const blockSubmit = (event: Event) => {
    attempted = true;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  window.addEventListener('submit', blockSubmit, true);
  try {
    for (const [index, target] of targets.entries()) {
      const { field, next } = resolve(fields[index]!);
      if (field !== target.field || next !== target.next) throw new Error('Form changed. Read the page again.');
      if (field.value === next) continue;
      const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, next);
      for (const type of ['input', 'change']) {
        field.dispatchEvent(new Event(type, { bubbles: true }));
        if (attempted) throw new Error('Blocked a form submission. Check the form before continuing.');
      }
      if (field.value !== next) throw new Error('The site changed the field value. Verify the form before continuing.');
    }
  } finally {
    window.removeEventListener('submit', blockSubmit, true);
  }
}

export async function prefillContactFields(request: Prefill) {
  const page = getTab(request.tab);
  if (agentRanJs(page) || new URL(page.url()).origin !== request.origin
      || page.frames().some(frame => stepOfFrameUrl(frame.url())?.kind === '3ds')
      || (await humanStepIn(page))?.kind !== 'captcha') {
    throw new Error('Prefill requires the original unscripted contact form with a pending CAPTCHA.');
  }
  await page.evaluate(fillContactFields, { origin: request.origin, fields: request.fields });
  return 'Contact fields set. Check the page with fl_snapshot. The CAPTCHA and submission remain with the user.';
}
