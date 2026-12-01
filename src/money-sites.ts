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
  'metamask.io', 'ledger.com', 'etoro.com', 'degiro.com', 'tradingview.com', 'interactivebrokers.com', 'robinhood.com', 'trade-republic.com', 'traderepublic.com',
]);
const MONEY_WORDS = /(?:^|[.-])(?:bank|banks|banque|banca|banco|bancaire|bancaria|sparkasse|volksbank|pay|paiement|paiements|payment|payments|pago|pagos|card|cards|carte|credit|crypto|wallet|invest|broker|bourse|trading)(?:[.-]|$)/;

/** Whether a registrable domain (paypal.com) is a known payment, bank or crypto service, or is named like one. */
export function isMoneySite(site: string): boolean {
  const s = site.toLowerCase();
  return MONEY_SITES.has(s) || MONEY_WORDS.test(s.replace(/\.[a-z]+$/, ''));
}
