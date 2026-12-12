// Local operator command. The trusted, access-controlled sandbox binding is
// mounted by the operator. Catalog data and guest cart handles remain on stdio.
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { connectAdobeShopperMcp } from '../src/adobeShopperMcpClient.js';

export async function runSandboxCommand({
  argv, env, stdin, stdout, fetchImpl, read = readFile, principal = userInfo().username,
}) {
  const [merchantId, storeId, name] = argv;
  const readTools = ['product_search', 'product_data', 'product_variants'];
  if (!merchantId || !storeId || argv.length > 3 || (name && name !== 'session' && !readTools.includes(name))) {
    throw new Error('Invalid invocation');
  }
  const client = await connectAdobeShopperMcp({
    env, fetchImpl, merchantId, storeId,
    resolveBinding: async () => {
      const binding = JSON.parse(await read(env.ADOBE_SHOPPER_BINDING_FILE, 'utf8'));
      if (!Array.isArray(binding.allowedOperatorUsers) || !binding.allowedOperatorUsers.includes(principal)) return null;
      return binding;
    },
  });
  const emit = result => stdout.write(JSON.stringify(result) + '\n');
  try {
    if (!name) return emit(client.listTools());
    if (name === 'session') {
      const requests = createInterface({ input: stdin, crlfDelay: Infinity });
      try {
        for await (const line of requests) {
          const command = JSON.parse(line);
          if (command.name === 'list') emit(client.listTools());
          else emit(await client.callTool(command.name, command.arguments));
        }
      } finally {
        requests.close();
      }
    } else {
      const args = JSON.parse(await read(env.ADOBE_SHOPPER_ARGUMENT_FILE, 'utf8'));
      emit(await client.callTool(name, args));
    }
  } finally {
    await client.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSandboxCommand({ argv: process.argv.slice(2), env: process.env, stdin: process.stdin, stdout: process.stdout })
    .catch(error => {
      const code = typeof error.code === 'string' && /^ADOBE_[A-Z_]+$/.test(error.code) ? error.code : 'INVALID_SANDBOX_INVOCATION';
      console.error(code);
      process.exitCode = 1;
    });
}
