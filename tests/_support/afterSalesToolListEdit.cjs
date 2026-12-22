'use strict';

// THE ONE EDIT THE AFTER-SALES CHANGE MADE TO THE NATIVE TOOL LIST, taken back out, for the harnesses that compare a
// tools/list with a hash captured on main before it: request_after_sales is no longer listed, and get_order's
// description says who handles a return. Everything else in the list still has to match main's bytes.
//
// The tool is put back from the surface's own declaration, which still exists (a leftover call is answered by it): the
// hash is what proves it is the one main listed.

const GET_ORDER_DESCRIPTION_ON_MAIN = 'Track an order you own. Read-only.';

/** { body, edited }: the list as main published it, and whether both halves of the edit were there to reverse. */
async function revertAfterSalesToolListEdit(body) {
  const { commerceToolDefinitions } = await import('../../mcp-server/src/commerceToolSurface.js');
  const answer = JSON.parse(body);
  const tools = answer.result && answer.result.tools;
  const at = Array.isArray(tools) ? tools.findIndex((tool) => tool.name === 'get_order') : -1;
  if (at < 0 || tools.some((tool) => tool.name === 'request_after_sales')) return { body, edited: false };
  const now = commerceToolDefinitions.find((tool) => tool.name === 'get_order').description;
  if (now === GET_ORDER_DESCRIPTION_ON_MAIN || !tools[at].description.startsWith(now)) return { body, edited: false };
  tools[at].description = GET_ORDER_DESCRIPTION_ON_MAIN + tools[at].description.slice(now.length);
  tools.splice(at + 1, 0, commerceToolDefinitions.find((tool) => tool.name === 'request_after_sales'));
  return { body: JSON.stringify(answer), edited: true };
}

module.exports = { revertAfterSalesToolListEdit };
