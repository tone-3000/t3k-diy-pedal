import assert from 'node:assert/strict';
import test from 'node:test';
import { readRig, asPreset, candidates } from '../src/lib/rig.ts';
import { createProbe, sourceLevels } from '../src/lib/audition.ts';
import { convertNamToNamb } from '../src/lib/namb.ts';

// Synthetic fixtures with the pedal dimensions. No account or model downloads.
const group = [1, 3, 7, 17, 41, 101, 239];
const taps = [...group, ...group, 1, 13, ...group];
const model = (channels = 3) => ({
  version: '0.7.0', architecture: 'WaveNet', sample_rate: 48000,
  config: { layers: [{
    channels, input_size: 1, condition_size: 1, layer1x1: { active: true },
    head: { out_channels: 1, kernel_size: 16, bias: true }, dilations: [...taps],
    kernel_sizes: taps.map((_, i) => i === 14 || i === 15 ? 15 : 6),
    activation: taps.map(() => ({ type: 'LeakyReLU', negative_slope: 0.01 })),
    gating_mode: taps.map(() => 'none'),
  }] },
  weights: Array(channels === 3 ? 1871 : 12146).fill(0.01),
});
const file = (json, name = 'capture.nam') => new File([JSON.stringify(json)], name);
const cstr = s => Buffer.from(s + '\0');
const count = n => !n ? Buffer.of(0) : n < 256 ? Buffer.of(1, n) : Buffer.of(2, n & 255, n >> 8);
function tree(tag, fields, children = []) {
  const values = Object.entries(fields).flatMap(([key, value]) => {
    const data = typeof value === 'number' && !Number.isInteger(value) ? Buffer.alloc(9)
      : typeof value === 'string' ? Buffer.concat([Buffer.of(5), cstr(value)])
      : typeof value === 'boolean' ? Buffer.of(value ? 2 : 3)
      : typeof value === 'number' ? Buffer.of(1, value, 0, 0, 0)
      : Buffer.concat([Buffer.of(8), value]);
    if (typeof value === 'number' && !Number.isInteger(value)) {
      data[0] = 4;
      data.writeDoubleLE(value, 1);
    }
    return [cstr(key), count(data.length), data];
  });
  return Buffer.concat([cstr(tag), count(Object.keys(fields).length), ...values, count(children.length), ...children]);
}

function desktop({
  stereoEnabled = false, v2 = true, activeModelId = 7, effect = false, before = [], after = [], capture = model(),
} = {}) {
  const cache = tree('ModelCache', {}, [
    tree('CachedModel', { modelId: 6, data: Buffer.from('unused invalid model') }),
    tree('CachedModel', { modelId: 7, data: Buffer.from(JSON.stringify(capture)) }),
    tree('CachedModel', { modelId: 9, data: Buffer.from('RIFF....WAVE') }),
  ]);
  const lane = tree('ChainBlocks', {}, [
    tree('ChainBlock', { type: 'nam', enabled: false }),
    ...before.map(fields => tree('ChainBlock', { activeModelId, ...fields }, [cache])),
    tree('ChainBlock', { type: 'nam', enabled: true, activeModelId, toneJson: '{"title":"Lead","url":"https://invalid.invalid/"}' }, [cache]),
    ...after.map(fields => tree('ChainBlock', { activeModelId, ...fields }, [cache])),
    tree('ChainBlock', effect ? { type: 'insert', effectType: 'vst3' } : { type: 'insert' }),
  ]);
  const body = tree('T3KPreset', { schemaVersion: 1 }, [tree('ChainSnapshot', { stereoEnabled }, [lane])]);
  const header = tree('T3KPresetHeader', { name: 'Lead' });
  return new File(v2 ? ['T3KH', Buffer.of(header.length, 0, 0, 0), header, body] : ['T3KB', body], 'Lead.t3kpreset');
}

test('Both desktop framings select the active bytes and ignore unused slots and catalog links', async () => {
  for (const v2 of [true, false]) {
    const rig = await readRig(desktop({ v2 }));
    assert.equal(rig.stages.length, 1);
    const preset = asPreset(rig.stages);
    assert.equal(preset.nam.model.name, 'Lead');
    assert.equal(preset.nam.model.model_url, '');
    assert.equal(preset.nam.model.id, 0);
    assert.equal(preset.nam.local, true);
    assert.equal(preset.nam2, null);
    assert.equal(preset.ir, null);
    assert.equal(convertNamToNamb(preset.nam.namJson).numWeights, 1871);
  }
});

test('Stereo, missing model data, active effects and truncation fail explicitly', async () => {
  await assert.rejects(readRig(desktop({ stereoEnabled: true })), /single serial chain/);
  await assert.rejects(readRig(desktop({ activeModelId: 8 })), /Missing audio/);
  await assert.rejects(readRig(desktop({ effect: true })), /Remove effects/);
  const preset = desktop();
  for (const n of [1, 4, 8, 24, 120, preset.size - 1])
    await assert.rejects(readRig(new File([preset.slice(0, n)], preset.name)), /Invalid or incomplete/);
});

test('Zero mix still drives the next NAM through Output, unlike a bypassed block', async () => {
  const boost = { type: 'nam', mix: 0, inputGain: 0, outputGain: 0.75 };
  const { stages } = await readRig(desktop({ before: [boost, { ...boost, enabled: false }] }));
  assert.equal(stages.length, 1);
  assert.equal(stages[0].controls.level, 10 ** (12 / 20));
  const pair = await readRig(desktop({ after: [boost, { type: 'nam', mix: 0.25 }] }));
  assert.equal(pair.stages.length, 2);
  assert.equal(pair.stages[1].controls.level, 10 ** (12 / 20));
  assert.equal(pair.stages[1].controls.mix, 0.25);
});

test('A comparison copies one probe into separate render buffers', () => {
  const inputs = [];
  const context = {
    createBuffer(channels, length, rate) {
      assert.deepEqual([channels, length, rate], [1, 68800, 48000]);
      return { getChannelData: () => ({ set: samples => inputs.push(samples) }) };
    },
  };
  const probe = createProbe();
  assert.notEqual(probe(context), probe(context));
  createProbe()(context);
  assert.equal(inputs.length, 3);
  assert.equal(inputs[0], inputs[1]);
  assert.notEqual(inputs[0], inputs[2]);
  assert.deepEqual(inputs[0], inputs[2]);
});

test('Desktop normalization applies the full gain to the NAM feeding the next model', async () => {
  for (const [loudness, normalize, gainDb] of [[-36, true, 18], [-36, false, 0], [0, true, -18], [undefined, true, 0]]) {
    const capture = { ...model(), metadata: { loudness } };
    const { stages } = await readRig(desktop({ capture, before: [{ type: 'nam', normalize }] }));
    assert.equal(stages[1].type, 'nam');
    const node = { outputGain: {}, setNormalize(on) { this.normalize = on; } };
    await sourceLevels(node, stages[0]);
    assert.equal(node.normalize, false);
    assert.equal(node.outputGain.value, 10 ** (gainDb / 20));
  }
});

test('Desktop cab gain must cancel in the level match before a rig can be compared', async () => {
  await assert.rejects(readRig(desktop({ after: [{ type: 'ir', mix: 0.25 }] })), /100% wet/);
  await assert.rejects(readRig(desktop({ after: [{ type: 'ir' }, { type: 'nam' }] })), /last/);
});

test('Desktop mono cab uses the left impulse even when the right channel would cancel it', async t => {
  const left = Float32Array.of(0.5, -0.25, 0, 0);
  const right = left.map(x => -x);
  const stereo = { numberOfChannels: 2, duration: left.length / 48000, getChannelData: i => [left, right][i] };
  globalThis.OfflineAudioContext = class {
    async decodeAudioData() { return stereo; }
    createBuffer(numberOfChannels, length) {
      const data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
      return { numberOfChannels, getChannelData: i => data[i] };
    }
  };
  t.after(() => { delete globalThis.OfflineAudioContext; });
  const cab = { type: 'ir', activeModelId: 9 };
  const mono = await readRig(desktop({ after: [{ ...cab, irStereo: false }] }));
  assert.equal(mono.stages[1].original.numberOfChannels, 1);
  assert.deepEqual(mono.stages[1].original.getChannelData(0), left);
  for (const fields of [cab, { ...cab, irStereo: true }]) {
    const rig = await readRig(desktop({ after: [fields] }));
    assert.equal(rig.stages[1].original, stereo);
    assert.deepEqual(asPreset(rig.stages).ir.samples, asPreset(mono.stages).ir.samples);
  }
});

test('Container rates must agree and all thresholds must increase, including unselected tiers', async () => {
  const container = {
    architecture: 'SlimmableContainer', sample_rate: 48000,
    config: { submodels: [{ max_value: 0.5, model: model() }, { max_value: 1, model: model(8) }] },
  };
  for (const change of [
    m => m.sample_rate = 44100,
    m => m.config.submodels[1].model.sample_rate = 44100,
    m => m.config.submodels[1].max_value = 0.25,
    m => m.config.submodels[1].max_value = 0.5,
    m => m.config.submodels[1].max_value = 0.99,
    m => m.config.submodels[0].max_value = null,
  ]) {
    const invalid = structuredClone(container);
    change(invalid);
    await assert.rejects(readRig(file(invalid)), /sample rate|max_value/);
    assert.throws(() => convertNamToNamb(invalid), /sample rate|max_value/);
  }
  delete container.config.submodels[0].model.sample_rate;
  container.config.submodels[1].max_value = 1.01;
  assert.equal((await readRig(file(container))).stages[0].lite.sample_rate, 48000);
});

test('A2 comparison keeps Full locally but writes Lite only and uses the container calibration', async () => {
  const container = {
    architecture: 'SlimmableContainer', metadata: { loudness: -12, input_level_dbu: 1.8 },
    config: { submodels: [{ max_value: 0.5, model: model() }, { max_value: 1, model: model(8) }] },
  };
  const { stages } = await readRig(file(container));
  assert.equal(stages[0].original.weights.length, 12146);
  const preset = asPreset(stages);
  assert.equal(preset.nam.namJson.weights.length, 1871);
  assert.deepEqual(preset.nam.namJson.metadata, container.metadata);
});

test('Distilled Lite models can omit inactive gating', async () => {
  const m = model();
  const layer = m.config.layers[0];
  delete layer.gating_mode;
  for (const gated of [undefined, false]) {
    layer.gated = gated;
    const { stages } = await readRig(file(m));
    assert.doesNotThrow(() => convertNamToNamb(stages[0].lite));
  }
  layer.gated = true;
  await assert.rejects(readRig(file(m)), /compatible Lite/);
});

test('Wrong rate, missing weights and impostors with the right weight count are rejected', async () => {
  for (const change of [
    m => m.sample_rate = 44100,
    m => m.weights.pop(),
    m => m.weights[0] = null,
    m => m.config.layers[0].dilations[8] = 4,
    m => m.config.layers[0].activation[0].type = 'Tanh',
    m => m.config.layers[0].head.bias = false,
    m => m.config.layers[0].gating_mode[0] = 'gated',
  ]) {
    const m = model();
    change(m);
    await assert.rejects(readRig(file(m)), /compatible Lite/);
  }
});

test('Candidates keep order, put NAM first and only occupy one second slot', () => {
  const amp = { type: 'nam', name: 'amp', lite: model() };
  const drive = { ...amp, name: 'drive' };
  const cab = { type: 'ir', processed: Float32Array.of(1, 0) };
  assert.deepEqual(candidates([drive, cab, amp]), [[drive, cab], [drive, amp]]);
  assert.deepEqual(candidates([drive, amp, cab]), [[drive, amp], [drive, cab], [amp, cab]]);
  assert.deepEqual(candidates([amp]), [[amp]]);
  assert.equal(asPreset([drive, amp]).ir, null);
  const preset = asPreset([amp, cab]);
  assert.equal(preset.nam2, null);
  assert.deepEqual(preset.ir.samples, [1, 0]);
  assert.throws(() => asPreset([drive, amp, cab]), /layout/);
});

test('Mix v1 preserves raw stage order and excludes its monitor trim', async () => {
  const data = Buffer.from(JSON.stringify(model())).toString('base64');
  const stages = ['Drive', 'Amp'].map(name => ({ type: 'nam', name, data }));
  const mix = { format: 't3k-mix', version: 1, sampleRate: 48000, outputGainDb: 5, stages };
  const rig = await readRig(file(mix, 'pair.mix.json'));
  assert.deepEqual(rig.stages.map(s => s.name), ['Drive', 'Amp']);
  const copy = await readRig(file(mix, 'pair.mix (1).json'));
  assert.deepEqual(copy.stages, rig.stages);
  assert.ok(rig.warnings[0].includes('trim'));
  assert.ok(rig.stages.every(s => !s.normalize));
  await assert.rejects(readRig(file({ ...mix, format: 'other' }, 'other.json')), /Mix v1/);
  await assert.rejects(readRig(file({ ...mix, version: 2 }, 'pair.mix.json')), /Mix v1/);
  stages[0].type = 'ir';
  await assert.rejects(readRig(file(mix, 'pair.mix.json')), /Invalid Mix/);
});
