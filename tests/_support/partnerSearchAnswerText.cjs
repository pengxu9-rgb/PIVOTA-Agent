'use strict';

// Answers captured before the /mcp door reduced `search_catalog` to partner fields, brought to what the door serves
// now: the SAME projection the door runs (mcp-server/src/partnerSearchAnswer.js) over the captured value, and nothing
// else. So a captured answer still pins every byte the projection keeps.
async function partnerSearchAnswerText(rpcText) {
  const { partnerSearchAnswer } = await import('../../mcp-server/src/partnerSearchAnswer.js');
  const body = JSON.parse(rpcText);
  const block = body.result.content[0];
  block.text = JSON.stringify(partnerSearchAnswer(JSON.parse(block.text)), null, 2);
  return JSON.stringify(body);
}

module.exports = { partnerSearchAnswerText };
