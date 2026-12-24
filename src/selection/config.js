'use strict';

/*
 * Product selection settings (Chance fix plan step 5). Read per call; never logged.
 *
 *   AGENT_PRODUCT_SELECTION_ENABLED   the dial: the MCP tool is listed and the picker API answers only while it is on
 *                                     (and AgenPas is on with its public base URL: the picker lives on that host).
 *   AGENT_SELECTION_LINK_SECRET       the HMAC secret for the picker's launch and session tokens: at least 32
 *                                     characters and NOT the AgenPas link secret (a token minted for one page must
 *                                     never verify on the other).
 *   AGENPAS_INTERNAL_SELECTION_KEY    the dedicated key for the backend's internal selection routes (X-Internal-Key),
 *                                     at least 32 characters, and not the AgenPas read or consent key (the backend
 *                                     refuses a shared key too).
 *   AGENT_SELECTION_DOOR_READ_ENABLED the picker's live door read (Peng 12-16), default off: on, the store's own UCP
 *                                     door is asked about the variants just before eligibility, quote and approve,
 *                                     and what it said goes to the backend (`door_reads` / `door_read`), which
 *                                     decides what it proves (pivota-backend services/a2a_door_live_proof.py).
 *   AGENT_SELECTION_CHAT_CHOICE_ENABLED the option the buyer names in the chat, default off: on, create_product_selection's
 *                                     variant_id is sent as the chat's word (`chosen_in_chat`), an open page moves to
 *                                     it, and the page opens on it with its price checked. The backend's own switch of
 *                                     the same name must be on FIRST: an older backend refuses the extra field.
 */

const agenpasConfig = require('../agenpas/config');

const MIN_SECRET_CHARS = 32;
const TRUTHY = new Set(['1', 'true', 'on', 'yes']);

function isEnabled(env = process.env) {
  return TRUTHY.has(String(env.AGENT_PRODUCT_SELECTION_ENABLED || '').trim().toLowerCase());
}

function doorReadEnabled(env = process.env) {
  return TRUTHY.has(String(env.AGENT_SELECTION_DOOR_READ_ENABLED || '').trim().toLowerCase());
}

function chatChoiceEnabled(env = process.env) {
  return TRUTHY.has(String(env.AGENT_SELECTION_CHAT_CHOICE_ENABLED || '').trim().toLowerCase());
}

function linkSecret(env = process.env) {
  const raw = String(env.AGENT_SELECTION_LINK_SECRET || '');
  if (raw.length < MIN_SECRET_CHARS) return null;
  return raw === String(env.AGENPAS_LINK_SECRET || '') ? null : raw;
}

function internalKey(env = process.env) {
  const raw = String(env.AGENPAS_INTERNAL_SELECTION_KEY || '').trim();
  if (raw.length < MIN_SECRET_CHARS) return '';
  const others = [env.AGENPAS_INTERNAL_READ_KEY, env.AGENPAS_INTERNAL_CONSENT_KEY].map((v) => String(v || '').trim());
  return others.includes(raw) ? '' : raw;
}

function publicBaseUrl(env = process.env) {
  return agenpasConfig.publicBaseUrl(env);
}

/** True only while every piece the picker needs is configured. Never throws. */
function available(env = process.env) {
  try {
    return isEnabled(env) && agenpasConfig.isEnabled(env) && Boolean(linkSecret(env)) && Boolean(publicBaseUrl(env))
      && Boolean(internalKey(env));
  } catch {
    return false;
  }
}

module.exports = { MIN_SECRET_CHARS, available, chatChoiceEnabled, doorReadEnabled, internalKey, isEnabled, linkSecret, publicBaseUrl };
