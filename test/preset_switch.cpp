// Host regression tests. Use the pinned A2-Lite engine's portable C kernels.
#include "preset_switch.h"
#include "daisyconvol/conv_engine.h"
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdio>
#include <fstream>
#include <limits>
#include <thread>
#include <vector>

using namespace t3k_pedal;

namespace
{
constexpr size_t frames = NAM_A2LITE_MAX_BUFFER_SIZE;
using Stereo = std::array<float, frames * 2>;

void TestAudio()
{
    PresetSwitch handoff;
    Stereo out;
    int calls = 0;
    const float dry = 0.75f;
    float wet[] = {-0.5f, -0.25f};
    auto block = [&](bool active) {
        out.fill(-2.f);
        int before = calls;
        handoff.Process(active, out.data(), frames, [&](unsigned side, bool on) {
            ++calls;
            out.fill(on ? wet[side] : dry);
        });
        assert(calls == before + 1); // No skipped or duplicate render.
    };

    handoff.Publish(0, 2); // Boot in slot 3.
    for(int i = 0; i < 250; ++i)
    {
        block(true); // Preparation can last any number of callback periods.
        for(float s : out)
            assert(s == wet[0]);
    }
    handoff.Publish(1, 3);
    assert(!handoff.Ready() && handoff.Playing() == 0);
    assert(handoff.CurrentPreset() == 2);
    block(true);
    // A bank request can arrive before the next rotary service.
    assert(handoff.CurrentPreset() == 3);
    assert(handoff.Ready() && handoff.Playing() == 1);
    for(size_t i = 0; i < frames; ++i)
    {
        assert(out[2*i] > wet[0] && out[2*i] <= wet[1]);
        assert(out[2*i] == out[2*i+1]);
        if(i > 0 && i < 16)
            assert(out[2*i] > out[2*i-2]);
        if(i >= 15)
            assert(out[2*i] == wet[1]);
    }

    // An identical level stays exactly flat, even on the switching block.
    wet[0] = wet[1];
    handoff.Publish(0, 1);
    block(true);
    assert(handoff.CurrentPreset() == 1);
    for(float sample : out)
        assert(sample == wet[1]);

    // Explicit bypass is never smoothed or interrupted by a bank change.
    handoff.Publish(1, 0);
    block(false);
    assert(handoff.CurrentPreset() == 0);
    for(float sample : out)
        assert(sample == dry);
    assert(handoff.Ready() && handoff.Playing() == 1);
    block(true);
    assert(out.front() == wet[1]);

    // Only a deliberate empty selection returns to dry when active.
    wet[0] = dry;
    handoff.Publish(0, 2);
    block(true);
    assert(out.back() == dry);
    block(true);
    assert(out.front() == dry && out.back() == dry);
}

void TestHandoff()
{
    PresetSwitch handoff;
    std::atomic<bool> stop{false};
    int installed[] = {0, -1};
    int heard = 0;
    std::thread audio([&] {
        Stereo out{};
        while(!stop.load())
            handoff.Process(true, out.data(), frames, [&](unsigned side, bool) {
                assert(installed[side] >= 0);
                assert(installed[side] == heard || installed[side] == heard + 1);
                heard = installed[side];
            });
    });
    for(int i = 1; i <= 1000; ++i)
    {
        unsigned idle = handoff.Playing() ^ 1u;
        installed[idle] = -1;
        std::this_thread::yield();
        installed[idle] = i;
        handoff.Publish(idle, i);
        while(!handoff.Ready())
            std::this_thread::yield();
        assert(handoff.CurrentPreset() == i);
    }
    stop.store(true);
    audio.join();
    assert(heard == 1000);
}

using daisyconvol::ConvEngine;
constexpr auto config = [] {
    ConvEngine::Config c;
    c.block_size       = 16;
    c.max_ir_len       = 4096;
    c.allow_background = false;
    return c;
}();

struct Engines
{
    nam_a2lite_weights_t weight[2];
    nam_a2lite_t inst[2];
    PresetMemory<ConvEngine::MediumFloats(config)> memory;
    alignas(32) float fast[ConvEngine::FastFloats(config)];
    ConvEngine conv;

    void Bind(PresetPlan& p)
    {
        if(p.ir)
        {
            float* medium = memory.StartCabinet();
            assert(reinterpret_cast<uintptr_t>(medium) % 32 == 0);
            assert(conv.Init(config, {fast, ConvEngine::FastFloats(config), 0},
                             {medium, ConvEngine::MediumFloats(config), 0}, {}));
            assert(conv.SetIR(p.ir, p.taps));
        }
        assert(p.Bind(weight, inst, memory));
    }

    void Reference(PresetPlan& p)
    {
        Bind(p);
        for(int i = 0; i < p.count; ++i)
            nam_a2lite_prewarm(&inst[i]);
    }

    std::array<float, frames> Render(const PresetPlan& p)
    {
        std::array<float, frames> signal{};
        signal[0] = 0.1f;
        for(int i = 0; i < p.count; ++i)
        {
            std::array<float, frames> tmp{};
            const float* in = signal.data();
            float* out = tmp.data();
            nam_a2lite_process(&inst[i], &in, &out, (int)frames);
            signal = tmp;
        }
        if(p.ir)
        {
            for(size_t i = 0; i < frames; i += 16)
                conv.ProcessBlock(signal.data() + i, signal.data() + i, 16);
        }
        return signal;
    }
};

void TestPlan()
{
    std::vector<uint8_t> bank(128);
    auto add = [&](const char* path, uint32_t& off, uint32_t& len) {
        std::ifstream file(path, std::ios::binary | std::ios::ate);
        assert(file && file.tellg() > 0);
        len = (uint32_t)file.tellg();
        off = (uint32_t)bank.size();
        bank.resize((off + len + 3u) & ~3u);
        file.seekg(0);
        assert(file.read(reinterpret_cast<char*>(bank.data() + off), len));
    };
    PresetEntry pair{};
    add("nam-a2-engine/test/captures/ac10-a2lite.namb", pair.nam_offset, pair.nam_size);
    add("nam-a2-engine/test/captures/ampeg-a2lite.namb", pair.nam2_offset, pair.nam2_size);
    auto one = pair;
    one.nam2_offset = one.nam2_size = 0;
    auto cab = one;
    cab.ir_offset = (uint32_t)bank.size();
    cab.ir_num_samples = 4096;
    bank.resize(bank.size() + 4096 * sizeof(float));

    auto read = [&](PresetPlan& p, const PresetEntry& e) {
        return p.Read(bank.data(), (uint32_t)bank.size(), 1, e, 4096);
    };
    PresetPlan p;
    assert(read(p, {}) && p.count == 0);
    assert(read(p, cab) && p.taps == 4096);
    auto bad = cab;
    bad.ir_num_samples = UINT32_MAX;
    assert(!read(p, bad));
    bad = cab;
    bad.ir_offset += 4;
    assert(!read(p, bad));
    const float nan = std::numeric_limits<float>::quiet_NaN();
    memcpy(bank.data() + cab.ir_offset, &nan, sizeof(nan));
    assert(!read(p, cab));
    bad = one;
    bad.nam_offset = 4;
    assert(!read(p, bad));
    bad.nam_offset = UINT32_MAX - 3;
    assert(!read(p, bad));
    bad = pair;
    bad.nam2_offset++;
    assert(!read(p, bad));
    bad = pair;
    bad.nam2_size = 0;
    assert(!read(p, bad));
    bank[pair.nam2_offset + 100] ^= 1;
    assert(!read(p, pair) && p.status == NAMB_ERR_CRC);
    bank[pair.nam2_offset + 100] ^= 1;

    const float impulse = 0.8f;
    memcpy(bank.data() + cab.ir_offset, &impulse, sizeof(impulse));
    memcpy(bank.data() + cab.ir_offset + 768, &impulse, sizeof(impulse));

    // Re-use both physical sides across changes, including IR -> dual NAM
    // and dual NAM -> IR in the same union. The reference FFT is single
    // threaded, so calls on the two banks are interleaved, never parallel.
    static Engines live[2]{}, reference{};
    // Cancel with one layer left in the second capture. Rebinding the
    // same storage must discard all partial state. Compare from sample 0,
    // before handoff smoothing, including ring wraps and short buffers.
    assert(read(p, pair));
    live[0].Bind(p);
    for(int i = 0; i < 45; ++i)
        assert(!p.WarmStep(live[0].inst));
    assert(p.warmed == 1 && p.layer == 22);
    assert(read(p, pair));
    live[0].Bind(p);
    while(!p.WarmStep(live[0].inst)) {}
    reference.Reference(p);
    for(int i = 0; i < p.count; ++i)
    {
        auto& a = live[0].inst[i];
        auto& b = reference.inst[i];
        assert(memcmp(a.la0_hbuf, b.la0_hbuf, 45 * sizeof(float)) == 0);
        for(int j = 0; j < 23; ++j)
            assert(a.la0_layers[j].wp == b.la0_layers[j].wp);
        for(int call = 0; call < 8 * (int)frames; ++call)
        {
            const int n = 1 + call % (int)frames;
            float input[frames] = {}, early[frames], full[frames];
            input[0] = call % 2 ? -0.25f : 0.125f;
            const float* in = input;
            float* x = early;
            float* y = full;
            nam_a2lite_process(&a, &in, &x, n);
            nam_a2lite_process(&b, &in, &y, n);
            assert(memcmp(early, full, n * sizeof(float)) == 0);
        }
    }

    const PresetEntry slots[] = {{}, one, pair, cab};
    for(unsigned side : {0u, 1u})
        for(const auto& old : slots)
            for(const auto& target : slots)
            {
                PresetPlan current;
                assert(read(current, old));
                auto& playing = live[side];
                auto& idle = live[side ^ 1u];
                playing.Reference(current);
                reference.Reference(current);
                PresetSwitch handoff;
                Stereo out;
                auto render = [&](unsigned index, bool) {
                    const auto signal = live[index].Render(index == side ? current : p);
                    for(size_t i = 0; i < frames; ++i)
                        out[2*i] = out[2*i + 1] = signal[i];
                };
                auto compare = [&](const PresetPlan& plan, size_t start) {
                    handoff.Process(true, out.data(), frames, render);
                    const auto expected = reference.Render(plan);
                    for(size_t i = start; i < frames; ++i)
                        assert(out[2*i] == expected[i] && out[2*i + 1] == expected[i]);
                };
                handoff.Publish(side, 0);
                compare(current, 0);

                assert(read(p, target));
                idle.Bind(p);
                int calls = 0;
                do
                {
                    compare(current, 0);
                    ++calls;
                } while(!p.WarmStep(idle.inst));
                assert(calls == std::max(1, p.count * 23));
                assert(p.WarmStep(idle.inst)); // polling twice must not advance the capture

                reference.Reference(p);
                handoff.Publish(side ^ 1u, 1);
                for(int block = 0; block < 16; ++block)
                    compare(p, block == 0 ? 15 : 0);
            }
}
} // namespace

int main()
{
    TestAudio();
    TestHandoff();
    TestPlan();
    std::puts("PASS: one render per callback, no mute, bypass, empty slot, 1000 handoffs,"
              " corrupt banks and 32 A2-Lite / cabinet transitions");
}
