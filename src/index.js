import { applyWaProtoPatch } from './proto-patch.js';

await applyWaProtoPatch();

const { startBot } = await import('./bot.js');
await startBot();
