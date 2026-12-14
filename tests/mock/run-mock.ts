// Run the mock Agent API standalone for manual testing:
//   npm run mock   ->  prints the URL and test key; point BARTPROXIES_API_URL / _KEY at them.
import { MockAgentApi, MOCK_KEY } from './mock-api.js';

const mock = new MockAgentApi({ balanceUsd: 100 });
const url = await mock.start();
process.stdout.write(`Mock BartProxies Agent API: ${url}\nTest key: ${MOCK_KEY}\nBalance: $100 (in memory). Ctrl+C to stop.\n`);
