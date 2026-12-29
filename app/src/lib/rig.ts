import type { Block, Preset } from './flash';
import { desktopTree } from './desktopPreset.ts';
import { processIr } from './bank.ts';
import { PEDAL_WEIGHT_COUNT, resolveSlimmableContainer } from './namb.ts';

const MiB = 1024 * 1024;
const MAX_STAGES = 4;
const decoder = new TextDecoder('utf-8', { fatal: true });

type Controls = { level: number; input: number; output: number; mix: number };
type Source = {
  type: 'nam' | 'ir';
  name: string;
  bytes: Uint8Array;
  slim: number;
  normalize: boolean;
  irStereo?: boolean;
  controls?: Controls;
};

interface StageInfo {
  name: string;
  changes: string[];
  controls?: Controls;
}

export type RigStage = StageInfo & (
  | { type: 'nam'; lite: A2; original: A2; normalize: boolean }
  | { type: 'ir'; processed: Float32Array; original: AudioBuffer }
);
export interface Rig {
  name: string;
  stages: RigStage[];
  warnings: string[];
}

function desktop(bytes: Uint8Array, warnings: string[]): Source[] {
  const root = desktopTree(bytes);
  const snapshot = root.children.find(t => t.tag === 'ChainSnapshot');
  if (!snapshot || snapshot.fields.stereoEnabled || snapshot.fields.branchAfterBlockId ||
      snapshot.fields.merged || snapshot.fields.branched)
    throw new Error('Choose a single serial chain. Flatten parallel or stereo routing on desktop first.');
  const lane = snapshot.children.find(t => t.tag === 'ChainBlocks');
  if (!lane) throw new Error('No desktop chain found.');
  const params = root.children.find(t => t.tag === 'Params')?.children;
  const input = Number(params?.find(t => t.fields.id === 'inputLevel')?.fields.value ?? 0.5);
  warnings.push('A includes the active models, gain and mix. B uses pedal levels and fully wet blocks. Desktop EQ, gate, pitch and stereo processing are excluded from both.');
  const sources: Source[] = [];
  let levelDb = (input - 0.5) * 48;
  let hasDryTrim = false;
  for (const { tag, fields, children } of lane.children) {
    if (tag !== 'ChainBlock') throw new Error('Unknown block in the desktop chain.');
    if (fields.enabled === false) continue;
    const type = fields.type;
    if (type === 'insert' && !fields.effectType) continue;
    if (type !== 'nam' && type !== 'ir') throw new Error('Remove effects and plug-ins or import a distilled A2-Lite model.');
    const post = Number(fields.outputGain ?? 0.5);
    const mix = Number(fields.mix ?? 1);
    if (![post, mix].every(n => n >= 0 && n <= 1)) throw new Error('Invalid desktop output or mix.');
    // processLane takes its dry copy before Input, then applies Output to
    // both paths. Carry a dry block's trim to the next split without using
    // a slot. A trailing trim cancels when matching the two audition levels.
    if (mix === 0) {
      levelDb += (post - 0.5) * 48;
      hasDryTrim ||= post !== 0.5;
      continue;
    }
    if (Math.abs(levelDb) > 120) throw new Error('Reduce the desktop input or dry block levels before comparing.');
    // The browser uses in-band normalization. Desktop uses unit energy and
    // a cab pad. This constant difference cancels only for a fully wet IR
    // at the end, before the final RMS match.
    if (type === 'ir' && mix !== 1) throw new Error('Set the desktop cabinet IR to 100% wet before comparing.');
    if (sources[sources.length - 1]?.type === 'ir')
      throw new Error('Place the desktop cabinet IR last before comparing.');
    if (children.some(t => t.tag === 'DynamicAmp')) throw new Error('Choose one static capture for Dynamic Amp before exporting.');
    const cache = children.find(t => t.tag === 'ModelCache');
    const data = cache?.children.find(t => t.tag === 'CachedModel' && t.fields.modelId === fields.activeModelId)?.fields.data;
    const title = typeof fields.toneJson === 'string' && JSON.parse(fields.toneJson)?.title;
    const name = typeof title === 'string' && title ? title.slice(0, 128) : type.toUpperCase() + ' ' + (sources.length + 1);
    if (!(data instanceof Uint8Array)) throw new Error('Missing audio for ' + name + '. Load it and save the preset again.');
    const pre = Number(fields.inputGain ?? 0.5);
    const slim = Number(fields.slimSize ?? 0);
    if (![pre, input, slim].every(n => n >= 0 && n <= 1)) throw new Error('Invalid level in ' + name);
    const controls = {
      level: 10 ** (levelDb / 20),
      input: 10 ** ((pre - 0.5) * 48 / 20),
      output: 10 ** ((post - 0.5) * 48 / 20), mix,
    };
    sources.push({
      type, name, bytes: data, slim, controls,
      normalize: fields.normalize !== false, irStereo: fields.irStereo !== false,
    });
    levelDb = 0;
  }
  if (hasDryTrim) warnings.push('A includes Output from blocks at 0% Mix. Those trims do not transfer to B.');
  return sources;
}

// The Mix app exports original, ordered files. Its monitor trim is not a stage.
function mix(bytes: Uint8Array, warnings: string[]): Source[] {
  const data = JSON.parse(decoder.decode(bytes));
  if (data?.format !== 't3k-mix' || data.version !== 1 || data.sampleRate !== 48000 ||
      !Array.isArray(data.stages) || data.stages.length > 3 || !Number.isFinite(data.outputGainDb) ||
      Math.abs(data.outputGainDb) > 120) throw new Error('Choose a 48 kHz Mix v1 file.');
  warnings.push('Mix monitor trim is excluded. The pedal sets its own levels.');
  return data.stages.map((s: { type: string; name: string; data: string }, i: number) => {
    if (!s || (s.type !== 'nam' && s.type !== 'ir') || typeof s.name !== 'string' || !s.name.length ||
        s.name.length > 128 || typeof s.data !== 'string' || (s.type === 'ir' ? i === 0 || i !== data.stages.length - 1 : i > 1))
      throw new Error('Invalid Mix stage.');
    const raw = atob(s.data);
    if (raw.length > 4 * MiB || btoa(raw) !== s.data) throw new Error('Invalid Mix file data.');
    const bytes = new Uint8Array(raw.length);
    for (let j = 0; j < raw.length; j++) bytes[j] = raw.charCodeAt(j);
    return { type: s.type, name: s.name, bytes, slim: 1, normalize: false };
  });
}

// Firmware executes a fixed network. The number of weights alone cannot prove
// that another WaveNet has the same head, taps, or activation.
const dilation = [1, 3, 7, 17, 41, 101, 239];
const taps = [...dilation, ...dilation, 1, 13, ...dilation];

interface Metadata { loudness?: number; input_level_dbu?: number; output_level_dbu?: number }
interface A2 {
  architecture: 'WaveNet';
  sample_rate: number;
  version: string;
  metadata: Metadata;
  config: Record<string, unknown>;
  weights: number[];
}

function checkedModel(json: ReturnType<typeof JSON.parse>, channels: number, name: string): A2 {
  const config = json?.config;
  const layer = config?.layers?.[0];
  const head = layer?.head;
  const weights = json?.weights;
  const valid = json?.architecture === 'WaveNet' && json.sample_rate === 48000 && typeof json.version === 'string' &&
    Array.isArray(config?.layers) && config.layers.length === 1 && (config.in_channels ?? 1) === 1 && !config.head && config.condition_dsp === undefined &&
    layer?.channels === channels && layer.input_size === 1 && layer.condition_size === 1 &&
    (layer.bottleneck ?? channels) === channels && !layer.head1x1?.active && layer.layer1x1?.active &&
    (layer.groups_input ?? 1) === 1 && (layer.groups_input_mixin ?? 1) === 1 && (layer.layer1x1.groups ?? 1) === 1 &&
    head?.out_channels === 1 && head.kernel_size === 16 && head.bias === true &&
    !Object.keys(layer).some(key => key.endsWith('_film') && layer[key]?.active) && !layer.slimmable &&
    [layer.kernel_sizes, layer.dilations, layer.activation].every(list => Array.isArray(list) && list.length === taps.length) &&
    (layer.gating_mode === undefined ? layer.gated === undefined || layer.gated === false :
      Array.isArray(layer.gating_mode) && layer.gating_mode.length === taps.length && layer.gating_mode.every((g: unknown) => g === 'none')) &&
    taps.every((d, i) => layer.dilations[i] === d && layer.kernel_sizes[i] === (i === 14 || i === 15 ? 15 : 6) &&
      layer.activation?.[i]?.type === 'LeakyReLU' && layer.activation[i].negative_slope === 0.01) &&
    Array.isArray(weights) && weights.length === (channels === 3 ? PEDAL_WEIGHT_COUNT : 12146) &&
    weights.every(x => Number.isFinite(x) && Number.isFinite(Math.fround(x)));
  if (!valid) throw new Error(name + ' needs a 48 kHz A2 model with a compatible Lite tier. You can also load a distilled Lite file.');
  const metadata: Metadata = {};
  for (const key of ['loudness', 'input_level_dbu', 'output_level_dbu'] as const) {
    const value = json.metadata?.[key];
    if (value == null) continue;
    if (!Number.isFinite(value) || (key === 'loudness' ? value <= -100 || value > 0 : Math.abs(value) > 60))
      throw new Error(name + ' has invalid levels.');
    metadata[key] = value;
  }
  return { architecture: 'WaveNet', version: json.version, sample_rate: 48000, metadata, config, weights };
}

async function prepare(source: Source): Promise<RigStage> {
  const { name, bytes, type, slim, normalize, controls } = source;
  const changes: string[] = [];
  if (bytes.length > 4 * MiB || !bytes.length) throw new Error(name + ' must be a non-empty file up to 4 MiB.');
  if (type === 'nam') {
    const json = JSON.parse(decoder.decode(bytes));
    const multi = json?.architecture === 'SlimmableContainer';
    const lite = checkedModel(multi ? resolveSlimmableContainer(json) : json, 3, name);
    const selected = multi ? resolveSlimmableContainer(json, slim) : null;
    const original = selected && selected.weights !== lite.weights ? checkedModel(selected, 8, name) : lite;
    if (original !== lite) changes.push('Full to Lite');
    return { type, name, original, lite, normalize, changes, controls };
  }
  if (decoder.decode(bytes.subarray(0, 4)) !== 'RIFF' || decoder.decode(bytes.subarray(8, 12)) !== 'WAVE')
    throw new Error(name + ' must be a WAV cab impulse.');
  const context = new OfflineAudioContext(1, 1, 48000);
  let original = await context.decodeAudioData(bytes.slice().buffer);
  const channel = original.getChannelData(0);
  if (original.duration > 2 || original.numberOfChannels > 2 || !channel.every(Number.isFinite) || !channel.some(x => Math.abs(x) > 1e-10))
    throw new Error(name + ' needs a non-silent mono or stereo cabinet IR up to two seconds.');
  const processed = processIr(channel, 48000);
  if (!processed.every(Number.isFinite) || !processed.some(x => x !== 0)) throw new Error('Could not prepare ' + name);
  if (original.numberOfChannels > 1) {
    changes.push('left channel only');
    // The desktop mono convolver uses channel zero, without a stereo downmix.
    if (source.irStereo === false) {
      original = context.createBuffer(1, channel.length, 48000);
      original.getChannelData(0).set(channel);
    }
  }
  if (processed.length < channel.length) changes.push('trimmed');
  changes.push('minimum phase · ' + processed.length + ' taps');
  return { type, name, original, processed, changes, controls };
}

export async function readRig(file: File): Promise<Rig> {
  if (!file.size || file.size > 32 * MiB) throw new Error('Choose a file up to 32 MiB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = file.name.slice(0, 128);
  const warnings: string[] = [];
  const sources: Source[] = /\.t3kpreset$/i.test(file.name) ? desktop(bytes, warnings)
    : /\.json$/i.test(file.name) ? mix(bytes, warnings)
    : /\.nam$/i.test(file.name) ? [{ type: 'nam', name, bytes, slim: 1, normalize: false }]
    : [];
  if (!sources.length || sources.length > MAX_STAGES || sources[0].type !== 'nam')
    throw new Error('Choose one to four active blocks, starting with an A2 NAM.');
  const stages = [];
  for (const source of sources) stages.push(await prepare(source));
  return { name, stages, warnings };
}

// Prefer preserving both slots when possible. All candidates retain source order.
export function candidates(stages: RigStage[]): RigStage[][] {
  if (stages.length === 1) return [stages];
  return stages.flatMap((first, i) => first.type === 'nam' ? stages.slice(i + 1).map(second => [first, second]) : []);
}

function localBlock(stage: RigStage): Block {
  const { name, type } = stage;
  const model = { id: 0, name, tone_id: 0, model_url: '', size: 'lite' as const };
  return {
    local: true, model, models: [model],
    tone: {
      id: 0, title: name, description: null, sizes: ['lite'], images: null, url: '',
      gear: type === 'ir' ? 'ir' : 'amp', platform: type, models_count: 1, downloads_count: 0, favorites_count: 0,
      user: { username: 'Local', id: '', url: '', avatar_url: null },
    },
  };
}

export function asPreset(stages: RigStage[]): Preset {
  const [a, b] = stages;
  if (a.type !== 'nam' || stages.length > 2) throw new Error('Invalid pedal layout.');
  return {
    nam: { ...localBlock(a), namJson: a.lite },
    nam2: b?.type === 'nam' ? { ...localBlock(b), namJson: b.lite } : null,
    ir: b?.type === 'ir' ? { ...localBlock(b), samples: Array.from(b.processed) } : null,
  };
}
