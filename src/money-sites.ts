import { getDomain, getPublicSuffix } from 'tldts';

// Payment, bank and crypto sites: the mail tools never read their codes or links, and password filling there
// follows a setting of its own (blocked unless the user opened it).
/** Payment, bank and crypto services, by registrable domain. */
const MONEY_SITES = new Set([
  'paypal.com', 'paypal.me', 'stripe.com', 'wise.com', 'revolut.com', 'klarna.com', 'adyen.com', 'squareup.com', 'square.com',
  'braintreegateway.com', 'checkout.com', 'mollie.com', 'gocardless.com', 'payoneer.com', 'venmo.com', 'cash.app', 'zelle.com',
  'skrill.com', 'neteller.com', 'paysafecard.com', 'lydia-app.com', 'sumup.com', 'payplug.com', 'lemonway.com', 'qonto.com',
  'n26.com', 'monzo.com', 'starlingbank.com', 'bunq.com', 'boursorama.com', 'boursobank.com', 'fortuneo.fr', 'hellobank.fr',
  'labanquepostale.fr', 'credit-agricole.fr', 'ca-paris.fr', 'lcl.fr', 'bnpparibas', 'mabanque.bnpparibas', 'societegenerale.fr',
  'sg.fr', 'creditmutuel.fr', 'cic.fr', 'caisse-epargne.fr', 'banquepopulaire.fr', 'hsbc.com', 'hsbc.fr', 'barclays.co.uk',
  'lloydsbank.com', 'natwest.com', 'santander.com', 'ing.com', 'americanexpress.com', 'visa.com', 'mastercard.com',
  'coinbase.com', 'binance.com', 'kraken.com', 'bitstamp.net', 'crypto.com', 'gemini.com', 'bitpanda.com', 'blockchain.com',
  'chase.com', 'wellsfargo.com', 'bankofamerica.com', 'citi.com', 'citibank.com', 'capitalone.com', 'usbank.com', 'schwab.com',
  'fidelity.com', 'vanguard.com', 'discover.com', 'ally.com', 'sofi.com', 'tdbank.com', 'pnc.com', 'nationwide.co.uk', 'halifax.co.uk',
  'tsb.co.uk', 'commerzbank.de', 'dkb.de', 'comdirect.de', 'unicredit.it', 'intesasanpaolo.com', 'bbva.com', 'caixabank.es', 'ubs.com',
  'postfinance.ch', 'abnamro.nl', 'rabobank.nl', 'kbc.be', 'belfius.be', 'shine.fr', 'memo.bank', 'axabanque.fr', 'monabanq.com',
  'metamask.io', 'ledger.com', 'etoro.com', 'degiro.com', 'tradingview.com', 'interactivebrokers.com', 'robinhood.com', 'trade-republic.com', 'traderepublic.com',
]);
/** A name of its own between dots or hyphens (pay.example.com, my-bank.example), or inside a longer one where it cannot mean anything else (bankofamerica, deutschebank). */
const MONEY_WORDS = /(?:^|[.-])(?:bank|banks|banque|banca|banco|bancaire|bancaria|sparkasse|volksbank|pay|paiement|paiements|payment|payments|pago|pagos|card|cards|carte|credit|crypto|wallet|invest|broker|bourse|trading)(?:[.-]|$)/;
const MONEY_INSIDE = /bank|banque|banca|banco|sparkasse|crypto|wallet|paypal/;
/** The names of the listed services, whatever the country they are reached under (paypal.fr, binance.us). Short ones (ing, cic, sg) only match their own address. */
const MONEY_BRANDS = new Set([...MONEY_SITES].map((s) => s.split('.')[0]!).filter((b) => b.length >= 5));

/** A host without its public suffix: "www.paypal.co.uk" gives "www.paypal". */
function named(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '');
  const suffix = getPublicSuffix(h, { allowPrivateDomains: true });
  return suffix && h.endsWith('.' + suffix) ? h.slice(0, -suffix.length - 1) : h;
}

/**
 * Whether a host or registrable domain is a known payment, bank or crypto service, or is named like one. Too wide
 * rather than too narrow: a site taken for one by mistake is only one the user opens in the settings.
 */
export function isMoneySite(site: string): boolean {
  const s = site.toLowerCase().replace(/\.$/, '');
  if (MONEY_SITES.has(s) || MONEY_SITES.has(getDomain(s, { allowPrivateDomains: true }) || s)) return true;
  const name = named(s);
  // The service's name is the site's own (paypal.fr), never a subdomain of another site (gemini.google.com).
  return MONEY_WORDS.test(name) || MONEY_INSIDE.test(name) || MONEY_BRANDS.has(name.split('.').pop()!);
}
