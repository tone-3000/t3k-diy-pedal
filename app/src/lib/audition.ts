import { Chain, IrNode, NamEngine } from 'neural-amp-modeler-wasm';
import type { NamNode, Stage } from 'neural-amp-modeler-wasm';
import { candidates, type RigStage } from './rig.ts';

// A fixed, local phrase lets both sides hear the same pick attacks. Leave
// silence for the Web Audio engine's load fade before the first note.
const RATE = 48000;
const NOTE = RATE / 3;
const LEAD = RATE / 10;
const FRAMES = LEAD + NOTE * 4;
const PICK = [82.407, 123.471, 164.814, 246.942];

function phrase() {
  const x = new Float32Array(FRAMES);
  PICK.forEach((f, index) => {
    for (let i = 0; i < NOTE; i++) {
      const t = i / RATE;
      let y = 0;
      for (let k = 1; k <= 18; k++)
        y += Math.sin(2 * Math.PI * k * f * t) * Math.exp(-t * (8 + 1.5 * k)) / k;
      x[LEAD + index * NOTE + i] = (index % 2 ? 0.1 : 0.04) * y * Math.min(1, i / 32, (NOTE - i) / 256);
    }
  });
  return x;
}

function monoBuffer(context: BaseAudioContext, samples: ArrayLike<number>) {
  const buffer = context.createBuffer(1, samples.length, RATE);
  buffer.getChannelData(0).set(samples);
  return buffer;
}

export { monoBuffer as cabBuffer };

// Keep the samples local to one comparison. Each render owns its AudioBuffer.
export function createProbe() {
  let samples: Float32Array | undefined;
  return (context: BaseAudioContext) => monoBuffer(context, samples ??= phrase());
}

// Presets omit the desktop loudness target. Match its -18 dB default
// without WASM's +/-12 dB cap before driving the next model.
export async function sourceLevels(node: NamNode, stage: Extract<RigStage, { type: 'nam' }>) {
  const loudness = stage.original.metadata.loudness;
  await node.setNormalize(false);
  node.outputGain.value = stage.normalize && loudness != null ? 10 ** ((-18 - loudness) / 20) : 1;
}

// Mirror the default hardware calibration and StageChain in t3k_pedal.cpp.
// Output calibration replaces normalization only when feeding another NAM.
export async function pedalLevels(node: NamNode, model: unknown, feedsNam: boolean) {
  const meta = (model as { metadata?: { input_level_dbu?: number; output_level_dbu?: number; loudness?: number } }).metadata;
  const input = meta?.input_level_dbu;
  const output = meta?.output_level_dbu;
  const loudness = meta?.loudness;
  const inputDb = input != null && Math.abs(input) <= 60 ? 2.2 - input : 0;
  const outputDb = feedsNam && output != null && Math.abs(output) <= 60 ? output - 2.2
    : loudness != null && loudness > -100 && loudness <= 0 ? -18 - loudness : 0;
  await node.setNormalize(false);
  node.inputGain.value = 10 ** (inputDb / 20);
  node.outputGain.value = 10 ** (outputDb / 20);
}

async function render(stages: RigStage[], pedal: boolean, signal: AbortSignal, probe: ReturnType<typeof createProbe>) {
  signal.throwIfAborted();
  const context = new OfflineAudioContext(1, FRAMES, RATE);
  const engine = await NamEngine.attach(context);
  const path: Stage[] = [];
  const nodes: NamNode[] = [];
  try {
    for (const [i, stage] of stages.entries()) {
      signal.throwIfAborted();
      let processor: NamNode | IrNode;
      if (stage.type === 'nam') {
        const node = await engine.createNode();
        nodes.push(node);
        await node.loadModel(JSON.stringify(pedal ? stage.lite : stage.original));
        if (pedal) await pedalLevels(node, stage.lite, stages[i + 1]?.type === 'nam');
        else await sourceLevels(node, stage);
        processor = node;
      } else {
        const ir = new IrNode(context);
        ir.load(pedal ? monoBuffer(context, stage.processed) : stage.original);
        processor = ir;
      }
      if (pedal || !stage.controls) path.push(processor);
      else {
        const { level, input, output, mix } = stage.controls;
        const gain = (value: number) => new GainNode(context, { gain: value });
        const split = gain(level);
        const pre = gain(input);
        const wet = gain(mix);
        const post = gain(output);
        split.connect(gain(1 - mix)).connect(post);
        split.connect(pre);
        if (processor instanceof IrNode) {
          pre.connect(processor.input);
          processor.output.connect(wet);
        } else pre.connect(processor).connect(wet);
        wet.connect(post);
        path.push({ input: split, output: post });
      }
    }
    const source = context.createBufferSource();
    source.buffer = probe(context);
    const chain = new Chain(context, path);
    source.connect(chain.input);
    chain.output.connect(context.destination);
    source.start();
    const audio = await context.startRendering();
    const x = audio.getChannelData(0);
    let sum = 0;
    for (const v of x) sum += v * v;
    const rms = Math.sqrt(sum / x.length);
    if (!Number.isFinite(rms) || rms < 1e-8) throw new Error('No usable sound. Check your levels and the IR.');
    for (let i = 0; i < x.length; i++) x[i] = x[i] / rms * Math.min(1, (x.length - i) / 512);
    return audio;
  } finally {
    for (const node of nodes) void node.dispose().catch(() => {});
  }
}

// Compare level-matched energy in eight broad bands for each note. Neighboring
// low-pass outputs form the bands. This ranks the available pairs on the test
// phrase, not arbitrary guitar playing or a full desktop effects chain.
function profile(audio: AudioBuffer) {
  const x = audio.getChannelData(0);
  const bands: number[] = [];
  const lower = new Float32Array(x.length);
  for (const cutoff of [125, 250, 500, 1000, 2000, 4000, 8000, Infinity]) {
    const a = 1 - Math.exp(-2 * Math.PI * cutoff / RATE);
    let low = 0;
    let energy = 0;
    for (let i = LEAD; i < x.length; i++) {
      low += a * (x[i] - low);
      energy += (low - lower[i]) ** 2;
      lower[i] = low;
      if ((i - LEAD + 1) % NOTE === 0) {
        bands.push(10 * Math.log10(Math.max(1e-5, energy / NOTE)));
        energy = 0;
      }
    }
  }
  return bands;
}

export async function compare(stages: RigStage[], signal: AbortSignal, distilled?: RigStage) {
  const probe = createProbe();
  const reference = await render(stages, false, signal, probe);
  const target = profile(reference);
  const fits = [];
  const pairs = distilled ? [[distilled]] : candidates(stages);
  for (const pair of pairs) {
    const audio = await render(pair, true, signal, probe);
    const delta = profile(audio).reduce((sum, level, i) => sum + Math.abs(level - target[i]), 0) / target.length;
    fits.push({ stages: pair, delta, audio });
  }
  // Preserve the RMS match and leave headroom on both sides.
  const buffers = [reference, ...fits.map(f => f.audio)].map(audio => audio.getChannelData(0));
  let peak = 0;
  for (const x of buffers) for (const v of x) peak = Math.max(peak, Math.abs(v));
  const gain = Math.min(0.06, 0.8 / peak);
  for (const x of buffers) for (let i = 0; i < x.length; i++) x[i] *= gain;
  return { reference, fits: fits.sort((a, b) => a.delta - b.delta) };
}
