(function () {
  'use strict';

  // The backend's scale for every purchase amount, not ISO 4217's: the Reap ledger
  // stores these currencies as whole units and every other currency in hundredths,
  // three-decimal ones (KWD, BHD ...) included (pivota-backend
  // services/reap_webhooks.py _ZERO_DECIMAL_CURRENCIES, minor_to_major). The A2A
  // markets use the same scale. tests/agenpas_money_scale_parity.node.test.cjs pins
  // this list to the backend's.
  var ZERO_DECIMAL = ['CLP', 'ISK', 'JPY', 'KMF', 'KRW', 'VND', 'XAF', 'XOF'];
  var zeroDecimal = new Set(ZERO_DECIMAL);
  // The chat card and the checkout show a purchase's amounts in one format. Both
  // pages are English (lang="en"), so amounts use en-US unless a caller names a
  // locale; the buyer's browser locale is never read.
  var DISPLAY_LOCALE = 'en-US';

  function formatPurchaseMoney(minor, currency, locale) {
    if (!Number.isSafeInteger(minor) || minor < 0 || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
    var digits = zeroDecimal.has(currency) ? 0 : 2;
    try {
      if (locale === undefined) locale = DISPLAY_LOCALE;
      var formatter = new Intl.NumberFormat(locale, {
        style: 'currency', currency: currency, minimumFractionDigits: digits, maximumFractionDigits: digits
      });
      if (minor === 0) return formatter.format(0);
      var factor = Math.pow(10, digits);
      var fraction = minor % factor;
      // At up to 15 decimal digits, division rounds back to the exact minor unit.
      // This path also works in WebViews that only implement NumberFormat.format.
      if (fraction === 0 || minor < 1e15) return formatter.format(minor / factor);
      // Split larger integers so the last cent survives even on engines that
      // coerce decimal strings to binary floats.
      var whole = (minor - fraction) / factor;
      var localizedFraction = new Intl.NumberFormat(locale, {
        minimumIntegerDigits: digits, useGrouping: false
      }).format(fraction);
      return formatter.formatToParts(whole).map(function (part) {
        return part.type === 'fraction' ? localizedFraction : part.value;
      }).join('');
    } catch (e) {
      return null;
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { formatPurchaseMoney: formatPurchaseMoney, ZERO_DECIMAL_CURRENCIES: ZERO_DECIMAL.slice() };
  }
  else if (typeof window !== 'undefined') window.agenpazFormatMoney = formatPurchaseMoney;
})();
