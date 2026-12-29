// Run with: node scripts/verify-flash.ts (Node 22.15+)
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { Preset } from '../src/lib/flash.ts';

// Resolve the app's extensionless TypeScript imports without Vite.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier.startsWith('./') && !specifier.endsWith('.ts') ? specifier + '.ts' : specifier, context);
  },
});
const { buildBankImage, emptyPresets } = await import('../src/lib/flash.ts');
hooks.deregister();

let decodes = 0;
class OfflineAudioContext {
  async decodeAudioData(data: ArrayBuffer) {
    decodes++;
    return { getChannelData: () => new Float32Array(data) };
  }
}
Object.assign(globalThis, { OfflineAudioContext });

const preset = (id: number, cab: number, url: string) => ({
  nam: {
    model: { id, name: `Amp ${id}` },
    namJson: { architecture: 'Linear', config: { receptive_field: 1 }, weights: [1] },
  },
  nam2: null,
  ir: { model: { id: cab, model_url: url } },
} as Preset);

const presets = [preset(1, 10, 'A.wav'), emptyPresets()[1], preset(3, 10, 'a.wav'), preset(4, 11, 'A.wav')];
const fetched: string[] = [];
async function fetchFile(url: string) {
  fetched.push(url);
  return new Float32Array(url === 'a.wav' ? [1, -0.5] : [1, 0.5]).buffer;
}

const bank = await buildBankImage(presets, fetchFile);
assert.deepEqual(fetched, ['A.wav', 'a.wav']);
assert.equal(decodes, 2);

// A distinct URL with identical samples must produce the same bytes in every slot.
fetched.length = 0;
const separate = [...presets.slice(0, 3), preset(4, 11, 'copy.wav')];
assert.deepEqual(await buildBankImage(separate, fetchFile), bank);
assert.deepEqual(fetched, ['A.wav', 'a.wav', 'copy.wav']);
assert.equal(decodes, 5);
