// What the Chrome Web Store API says when it refuses a request, read from the body of its error answer.

/**
 * The refusal in an error body of the API: Google's message, its reason code (the `reason` of the ErrorInfo detail,
 * e.g. INVALID_ITEM_METADATA) and the page Google points to (the Help detail), when the body carries them.
 */
export function refusalOf(body) {
  const error = body?.error;
  if (!error) return { message: '' };
  const details = Array.isArray(error.details) ? error.details : [];
  const reason = details.find((d) => typeof d?.reason === 'string')?.reason;
  const link = details.flatMap((d) => (Array.isArray(d?.links) ? d.links : [])).find((l) => typeof l?.url === 'string')?.url;
  return { message: String(error.message || ''), ...(reason ? { reason } : {}), ...(link ? { link } : {}) };
}

/**
 * The store took the package and refused to send it to review because of the item itself (its listing, its privacy
 * answers), not of the package: what is said to the person publishing. null for any other refusal.
 */
export function listingRefusal(refusal, version, dashboard) {
  if (refusal.reason !== 'INVALID_ITEM_METADATA') return null;
  return [
    `Version ${version} is uploaded and waits as a draft, but the Chrome Web Store refused to send it to review: the item itself (its store listing or its privacy answers) does not meet the store's requirements (INVALID_ITEM_METADATA).`,
    `Google says: ${refusal.message}`,
    `The API does not say which field. Open the item in the Developer Dashboard, fix what it marks, then run this command again: ${refusal.link || dashboard}`,
    'Nothing was submitted, and the version already published stays online.',
  ].join('\n');
}
