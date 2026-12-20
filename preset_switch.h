#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>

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

// Bank data stays in memory-mapped flash. Only the main loop touches this
// plan. Physical engine 0 or 1 can be first, independent of signal order.
struct PresetPlan
{
    const uint8_t* data[2] = {};
    namb_model_t   nam[2]  = {};
    const float*   ir      = nullptr;
    uint32_t       taps    = 0;
    int            first   = 0;
    int            count   = 0;
    int            warmed  = 0;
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

    // First call while playing with the current engine count. Call again
    // with zero only after audio has released the old chain.
    bool Warm(int playing, int playing_first, nam_a2lite_weights_t* weights,
              nam_a2lite_t* inst, nam_a2lite_state_t* state)
    {
        if(playing == 1)
            first = playing_first ^ 1;
        for(; warmed < count && warmed < 2 - playing; ++warmed)
        {
            const int   slot = first ^ warmed;
            const auto& m    = nam[warmed];
            if(nam_a2lite_load_weights(&weights[slot], m.weights, (int)m.weight_count))
                return false;
            nam_a2lite_init(&inst[slot], &weights[slot], &state[slot]);
            nam_a2lite_prewarm(&inst[slot]);
        }
        return true;
    }
};

// Main requests the handoff. Only the callback may acknowledge it, after
// the last access to the old chain. Never wait for the other side.
class PresetSwitch
{
    enum Phase : uint32_t { Playing, FadeOut, Loading, FadeIn };
    static_assert(std::atomic<Phase>::is_always_lock_free, "ISR needs lock-free loads");
    std::atomic<Phase> phase_{Playing};

  public:
    bool Ready() const { return phase_.load(std::memory_order_acquire) == Playing; }
    void Request() { phase_.store(FadeOut, std::memory_order_release); }
    bool CanInstall() const { return phase_.load(std::memory_order_acquire) == Loading; }
    void Publish() { phase_.store(FadeIn, std::memory_order_release); }

    // Interleaved stereo. An explicit footswitch bypass always plays dry.
    template <class Render>
    void Process(bool active, float* out, size_t frames, Render render)
    {
        const Phase p = phase_.load(std::memory_order_acquire);
        if(active && p == Loading)
        {
            memset(out, 0, frames * 2 * sizeof(float));
            return;
        }
        render(active);
        if((p != FadeOut && p != FadeIn) || !frames)
            return;
        if(active)
        {
            // Leave the full-level endpoint untouched even if the inverse
            // length rounds down (47 * (1.f / 47) is not exactly one).
            const size_t last = frames - 1;
            const float step = last ? 1.f / last : 0.f;
            const size_t zero = p == FadeOut ? last : 0;
            out[2 * zero] = out[2 * zero + 1] = 0.f;
            for(size_t i = 1; i < last; ++i)
            {
                float g = step * (p == FadeOut ? last - i : i);
                out[2 * i]     *= g;
                out[2 * i + 1] *= g;
            }
        }
        phase_.store(p == FadeOut ? Loading : Playing, std::memory_order_release);
    }
};
} // namespace t3k_pedal
