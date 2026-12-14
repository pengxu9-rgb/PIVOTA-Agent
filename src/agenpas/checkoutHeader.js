'use strict';

// All buyer pages share the same header. The public shell has no verified assistant identity.
const checkoutHeader = `<header class="checkout-bar">
  <picture>
    <source media="(max-width: 359.98px) and (prefers-color-scheme: dark)" srcset="/agenpas/assets/agenpaz-mark-dark.svg">
    <source media="(max-width: 359.98px)" srcset="/agenpas/assets/agenpaz-mark-light.svg">
    <source media="(prefers-color-scheme: dark)" srcset="/agenpas/assets/agenpaz-lockup-dark.svg">
    <img class="checkout-logo" src="/agenpas/assets/agenpaz-lockup-light.svg" width="112" height="28" alt="AgenPaz">
  </picture>
  <span class="checkout-secure"><svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="10" height="7" rx="2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>Secure</span>
</header>
<p class="checkout-context">Started in your chat<span id="checkout-assistant" hidden> with <bdi id="checkout-assistant-name"></bdi></span></p>`;

module.exports = { checkoutHeader };
