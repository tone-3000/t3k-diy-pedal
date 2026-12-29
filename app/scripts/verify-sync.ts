// Run with: node scripts/verify-sync.ts (Node 22.15+)
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import type { SyncClient } from '../src/lib/sync.ts';
import type { Model, Tone } from '../src/types.ts';

// Resolve the app's extensionless relative imports when running without Vite.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(/^\.\/[^.]+$/.test(specifier) ? `${specifier}.ts` : specifier, context);
  },
});
const { resolvePedalBank } = await import('../src/lib/sync.ts');
hooks.deregister();

const model = (id: number): Model => ({
  id, tone_id: 7, name: String(id), size: 'lite', model_url: id === 2 ? 'cab.wav' : 'amp.nam',
});
let models = 0, tones = 0, lists = 0;
const client: SyncClient = {
  async getModel(id) { models++; return model(id); },
  async getTone(id): Promise<Tone> {
    if (++tones === 1) throw new Error('offline');
    return {
      id, title: 'Amp', description: null, gear: 'amp', platform: 'nam', sizes: ['lite'], images: null,
      models_count: 2, downloads_count: 0, favorites_count: 0, url: '',
      user: { id: '1', username: 'test', avatar_url: null, url: '' },
    };
  },
  async listModels() {
    if (++lists === 1) return new Promise<never>(() => {});
    return { data: [model(2), model(3)], page: 1, page_size: 2, total: 2, total_pages: 1 };
  },
};

const entry = { name: 'Amp', hasNam: true, namModelId: 1, block2: 'ir' as const, block2ModelId: 2 };
const bank = { current: 1, presets: [entry, entry, entry] };
// The first tone fails and its list never settles. The next block must retry both.
const result = await Promise.race([resolvePedalBank(bank, client), setImmediate()]);
assert.ok(result, 'Sync waited for the stalled list');
const { presets, selected, warnings } = result;
assert.deepEqual([models, tones, lists], [2, 2, 2]);
assert.equal(selected, 1);
assert.deepEqual(warnings, ['Preset 1 (Amp): block 1 could not be loaded from TONE3000 (offline).']);
const [failed, a, b] = presets;
assert.equal(failed.ir, null);
assert.deepEqual(a.nam!.models.map((m) => m.id), [1, 3]); // active model missing from list
assert.deepEqual(a.ir!.models.map((m) => m.id), [2]);
assert.equal(a.nam!.namJson, null);
a.nam!.model.name = 'changed';
a.nam!.models[1].name = 'changed';
a.nam!.tone.user.username = 'changed';
assert.equal(b.nam!.model.name, '1');
assert.equal(b.nam!.models[1].name, '3');
assert.equal(b.nam!.tone.user.username, 'test');
assert.deepEqual((await resolvePedalBank(bank, client)).presets[0], b);
assert.deepEqual([models, tones, lists], [4, 3, 3]);
console.log('Sync checks passed');
