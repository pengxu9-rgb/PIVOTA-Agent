import { createRemoteMcpAdapter } from './remoteMcpAdapter.js';
import { ToolValidationError } from './commerceToolSurface.js';
import cardSetup from '../../src/agenpas/cardSetup.js';

const tool = Object.freeze({
  name: 'open_binding_page',
  description: 'Return the AgenPaz card setup link. The buyer signs in and confirms in their browser before a card session is created.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
});

// Preserve the live tool list (including flag-driven tools) on every request. The adapter input flag
// is supplied by the authenticated native door; neither tool arguments nor headers can set it.
export function createNativeCardSetupAdapter(surface, opts) {
  const normal = createRemoteMcpAdapter(surface, opts);
  const pilot = createRemoteMcpAdapter({
    get tools() { return [...surface.tools, tool]; },
    callTool(name, args, ...rest) {
      if (name !== tool.name) return surface.callTool(name, args, ...rest);
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
        throw new ToolValidationError('The card setup link takes no arguments.');
      }
      return { buyer_url: cardSetup.PAGE_URL, status: 'awaiting_buyer' };
    },
  }, opts);
  return {
    handleJsonRpc(req) {
      return (req.cardSetupEligible === true ? pilot : normal).handleJsonRpc(req);
    },
  };
}
