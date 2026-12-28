#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <new>

extern "C"
{
#include "nam_a2lite.h"
}
#include "namb_reader.h"

namespace t3k_pedal
{
struct ModelBankHeader
{
    uint32_t magic;
    uint32_t version;
    uint32_t num_presets;
    uint32_t reserved[13];
};
static_assert(sizeof(ModelBankHeader) == 64, "ModelBankHeader must be 64 bytes");

struct PresetEntry
{
    char     name[32];
    uint32_t nam_offset;
    uint32_t nam_size;
    uint32_t nam2_offset;
    uint32_t nam2_size;
    uint32_t ir_offset;
    uint32_t ir_num_samples;
    uint32_t nam_model_id;
    uint32_t block2_model_id;
};
static_assert(sizeof(PresetEntry) == 64, "PresetEntry must be 64 bytes");

// Each side has a first NAM. The second block is a NAM or a cabinet,
// never both. Begin the chosen member's lifetime in place on the idle
// side. No heap, no SDRAM and no clearing a large temporary on the stack.
template <size_t CabinetFloats>
struct PresetMemory
{
    struct alignas(32) Cabinet { float samples[CabinetFloats]; };
    nam_a2lite_state_t first;
    union
    {
        nam_a2lite_state_t second;
        Cabinet            cabinet;
    };

    float* StartCabinet() { return (new (&cabinet) Cabinet)->samples; }
    nam_a2lite_state_t* StartNam(int i)
    {
        return i == 0 ? &first : new (&second) nam_a2lite_state_t;
    }
};

// Bank data stays in memory-mapped flash. Only the main loop touches this
// plan and the inactive engines until it publishes a complete chain.
struct PresetPlan
{
    const uint8_t* data[2] = {};
    namb_model_t   nam[2]  = {};
    const float*   ir      = nullptr;
    uint32_t       taps    = 0;
    int            count   = 0;
    int            warmed  = 0;
    int            layer   = 0;
    namb_status_t  status  = NAMB_OK;

    // Firmware uses -ffast-math. Inspect bits so NaN/Inf checks survive it.
    static bool Finite(const float* values, uint32_t n)
    {
        for(uint32_t i = 0; i < n; ++i)
        {
            uint32_t bits;
            memcpy(&bits, values + i, sizeof(bits));
            if((bits & 0x7f800000u) == 0x7f800000u)
                return false;
        }
        return true;
    }

    // Validate the entire selection before touching either live engine.
    bool Read(const uint8_t* base, uint32_t bytes, uint32_t entries,
              const PresetEntry& e, uint32_t max_taps)
    {
        *this = {};
        if(bytes < sizeof(ModelBankHeader)
           || entries > (bytes - sizeof(ModelBankHeader)) / sizeof(PresetEntry))
            return false;
        const auto start = sizeof(ModelBankHeader) + sizeof(PresetEntry) * entries;
        auto fits = [=](uint32_t off, uint32_t len) {
            return off >= start && off % 4 == 0 && off <= bytes && len <= bytes - off;
        };
        if((e.nam2_size == 0) != (e.nam2_offset == 0)
           || (e.ir_num_samples == 0) != (e.ir_offset == 0)
           || (e.nam2_size && e.ir_num_samples))
            return false;
        if(!e.nam_size)
            return !e.nam_offset && !e.nam2_size && !e.ir_num_samples;

        count = e.nam2_size ? 2 : 1;
        for(int i = 0; i < count; ++i)
        {
            const auto off = i ? e.nam2_offset : e.nam_offset;
            const auto len = i ? e.nam2_size : e.nam_size;
            if(!fits(off, len))
                return false;
            data[i] = base + off;
            auto& m = nam[i];
            status = namb_parse(data[i], len, &m);
            if(status == NAMB_OK)
                status = namb_verify_crc(data[i], len);
            if(status == NAMB_OK)
                status = namb_check_a2lite(&m);
            if(status != NAMB_OK || !Finite(m.weights, m.weight_count))
                return false;
        }
        if(e.ir_num_samples)
        {
            if(e.ir_num_samples > bytes / sizeof(float)
               || !fits(e.ir_offset, e.ir_num_samples * sizeof(float)))
                return false;
            ir   = reinterpret_cast<const float*>(base + e.ir_offset);
            taps = e.ir_num_samples < max_taps ? e.ir_num_samples : max_taps;
            if(!Finite(ir, taps))
                return false;
        }
        return true;
    }

    template <size_t N>
    bool Bind(nam_a2lite_weights_t* weights, nam_a2lite_t* inst, PresetMemory<N>& memory)
    {
        for(int i = 0; i < count; ++i)
        {
            if(nam_a2lite_load_weights(&weights[i], nam[i].weights, (int)nam[i].weight_count))
                return false;
            nam_a2lite_init(&inst[i], &weights[i], memory.StartNam(i));
        }
        return true;
    }

    // A freshly bound A2 Lite is feed-forward. At silence the first
    // layer sees all zeros. Once a layer's input history is constant,
    // a single frame gives its settled output for the next layer's ring.
    // Yield between layers so a newer selection can still cancel the plan.
    bool WarmStep(nam_a2lite_t* inst)
    {
        if(warmed == count)
            return true;
        auto& engine = inst[warmed];
        auto& layers = engine.la0_layers;
        constexpr int block = NAM_A2LITE_MAX_BUFFER_SIZE;
        constexpr int depth = 23;
        constexpr int head  = 15;
        constexpr int width = 3;
        // The pinned kernel has 23 residual layers plus a sentinel.
        static_assert(NAM_A2LITE_API_VERSION == 2 && block == 48
                      && NAM_A2LITE_PREWARM_SAMPLES == 6347
                      && sizeof(layers) == (depth + 1) * sizeof(layers[0])
                      && sizeof(engine.la0_hbuf) == width * (head + block) * sizeof(float),
                      "Recheck silent history when changing the A2 Lite kernel.");

        if(layer == 0)
        {
            // Finish on the same ring columns as the full silence pass.
            constexpr int skip = NAM_A2LITE_PREWARM_SAMPLES - (depth - 1 + head);
            for(int i = 0; i < depth; ++i)
                layers[i].wp = skip % layers[i].cols;
        }
        const float silence[block] = {};
        float scratch[block];
        const float* in = silence;
        float* out = scratch;
        const bool last = layer == depth - 1;
        nam_a2lite_process(&engine, &in, &out, last ? head : 1);
        if(last)
        {
            // The final 15 frames settle the convolution head.
            ++warmed;
            layer = 0;
            return warmed == count;
        }

        // Copy the most recent residual, including the wraparound mirror.
        float* ring = layers[layer].out;
        const auto& next = layers[++layer];
        const int col = next.wp == 0 ? next.cols - 1 : next.wp - 1;
        float settled[width];
        memcpy(settled, ring + width * col, sizeof(settled));
        for(int i = 0; i < next.cols + block; ++i)
            memcpy(ring + width * i, settled, sizeof(settled));
        return false;
    }
};

// Single producer (main), single consumer (ISR). Main owns the inactive
// side only after the callback acknowledges the previous publication.
class PresetSwitch
{
    static_assert(std::atomic<unsigned>::is_always_lock_free, "ISR needs lock-free loads");
    std::atomic<unsigned> requested_{0}, playing_{0};
    int preset_[2] = {}; // Main loop only. USB reads the slot on the acknowledged side.
    float previous_ = 0.f;
    bool was_active_ = false;

  public:
    unsigned Playing() const { return playing_.load(std::memory_order_acquire); }
    int CurrentPreset() const { return preset_[Playing()]; }
    bool Ready() const { return Playing() == requested_.load(std::memory_order_relaxed); }
    void Publish(unsigned side, int preset)
    {
        preset_[side] = preset;
        requested_.store(side, std::memory_order_release);
    }

    // Render one real block even on the switching callback. Smooth a step
    // over the first 16 frames (1/3 ms at 48 kHz) from the last mono output
    // toward each fresh sample. The weights always sum to one. No overlap,
    // delayed block, forced zero, or fallback dry path.
    template <class Render>
    void Process(bool active, float* out, size_t frames, Render render)
    {
        if(!frames)
            return;
        const unsigned side = requested_.load(std::memory_order_acquire);
        const bool changed = side != playing_.load(std::memory_order_relaxed);
        render(side, active);
        if(changed && active && was_active_)
        {
            constexpr size_t length = 16;
            const size_t n = frames < length ? frames : length;
            for(size_t i = 0; i + 1 < n; ++i)
            {
                const float t = float(i + 1) / float(n);
                const float s = previous_ + (out[2 * i] - previous_) * t;
                out[2 * i] = out[2 * i + 1] = s;
            }
        }
        previous_   = out[2 * (frames - 1)];
        was_active_ = active;
        if(changed)
            playing_.store(side, std::memory_order_release);
    }
};
} // namespace t3k_pedal
