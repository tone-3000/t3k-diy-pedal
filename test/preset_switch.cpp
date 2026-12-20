// Host regression tests. Use the pinned A2-Lite engine's portable C kernels.
#include "preset_switch.h"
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
    bool empty = false;
    const float dry = 0.75f;
    auto block = [&](bool active) {
        out.fill(-2.f);
        handoff.Process(active, out.data(), frames, [&](bool on) {
            ++calls;
            out.fill(on && !empty ? -0.5f : dry);
        });
    };

    block(true);
    assert(out.front() == -0.5f && handoff.Ready());
    handoff.Request();
    assert(!handoff.Ready() && !handoff.CanInstall());
    block(true);
    assert(handoff.CanInstall() && out.front() == -0.5f && out.back() == 0.f);
    for(size_t i = 1; i < frames; ++i)
        assert(out[2*i] > out[2*i-2] && out[2*i] == out[2*i+1]);

    for(int i = 0; i < 250; ++i)
    {
        block(true);
        assert(std::all_of(out.begin(), out.end(), [](float v) { return v == 0; }));
    }
    assert(calls == 2);
    block(false); // explicit bypass still works during the load
    for(float sample : out)
        assert(sample == dry);
    handoff.Publish();
    assert(!handoff.CanInstall() && !handoff.Ready());
    block(true);
    assert(out.front() == 0.f && out.back() == -0.5f && handoff.Ready());
    for(size_t i = 1; i < frames; ++i)
        assert(out[2*i] < out[2*i-2] && out[2*i] == out[2*i+1]);

    // Assigned -> deliberate empty fades back to dry.
    handoff.Request();
    block(true);
    empty = true;
    handoff.Publish();
    block(true);
    assert(out.front() == 0 && out.back() == dry);
    block(true);
    assert(out.front() == dry && out.back() == dry);

    // Bypassed throughout a switch, including the two transition blocks.
    handoff.Request();
    block(false);
    assert(out.front() == dry && out.back() == dry && handoff.CanInstall());
    empty = false;
    handoff.Publish();
    block(false);
    assert(out.front() == dry && out.back() == dry && handoff.Ready());
}

void TestHandoff()
{
    PresetSwitch handoff;
    std::atomic<bool> stop{false};
    int installed = 0;
    int heard     = 0;
    std::thread audio([&] {
        Stereo out{};
        while(!stop.load())
            handoff.Process(true, out.data(), frames, [&](bool) {
                assert(installed >= 0);
                heard = installed;
            });
    });
    for(int i = 1; i <= 1000; ++i)
    {
        handoff.Request();
        while(!handoff.CanInstall())
            std::this_thread::yield();
        assert(heard == i - 1);
        installed = -1;
        std::this_thread::yield();
        installed = i;
        handoff.Publish();
        while(!handoff.Ready())
            std::this_thread::yield();
    }
    stop.store(true);
    audio.join();
    assert(heard == 1000);
}

struct Engines
{
    nam_a2lite_weights_t weight[2];
    nam_a2lite_t         inst[2];
    nam_a2lite_state_t   state[2];

    void Warm(PresetPlan& p, int playing, int first)
    {
        assert(p.Warm(playing, first, weight, inst, state));
    }

    std::array<float, frames> Render(int first, int count)
    {
        std::array<float, frames> signal{};
        signal[0] = 0.1f;
        for(int i = 0; i < count; ++i)
        {
            std::array<float, frames> tmp{};
            const float* in = signal.data();
            float* out = tmp.data();
            nam_a2lite_process(&inst[first ^ i], &in, &out, (int)frames);
            signal = tmp;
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

    static Engines live{}, fresh{};
    for(int old = 0; old <= 2; ++old)
        for(int first = 0; first <= 1; ++first)
            for(const auto& target : {one, pair})
            {
                PresetPlan current;
                assert(read(current, pair));
                current.first = first;
                PresetPlan control = current;
                live.Warm(current, 0, 0);
                fresh.Warm(control, 0, 0);
                assert(live.Render(first, old) == fresh.Render(first, old));

                assert(read(p, target));
                live.Warm(p, old, first);
                assert(p.warmed == std::min(p.count, 2 - old));
                assert(live.Render(first, old) == fresh.Render(first, old));
                live.Warm(p, 0, 0);
                assert(p.warmed == p.count);
                PresetPlan reference;
                assert(read(reference, target));
                fresh.Warm(reference, 0, 0);
                for(int block = 0; block < 16; ++block)
                    assert(live.Render(p.first, p.count) == fresh.Render(0, p.count));
            }
}
} // namespace

int main()
{
    TestAudio();
    TestHandoff();
    TestPlan();
    std::puts("PASS: stereo ramps, bypass, empty slot, 250 mute blocks, 1000 handoffs,"
              " corrupt banks and 12 real A2-Lite transitions");
}
