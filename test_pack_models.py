"""Run with python -m unittest test_pack_models."""

import struct
import tempfile
import unittest
import wave
from pathlib import Path

import convert_ir
import pack_models


class PresetToolsTest(unittest.TestCase):
    def test_signed_24_bit_channel_zero(self):
        samples = [-8388608, -65537, -1, 0, 1, 65535, 8388607]
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / 'cab.wav')
            for channels in (1, 2):
                with wave.open(path, 'wb') as out:
                    out.setparams((channels, 3, 48000, 0, 'NONE', ''))
                    for x in samples:
                        out.writeframesraw(x.to_bytes(3, 'little', signed=True)
                                           + b'\x12\x34\x56' * (channels - 1))
                for reader in (convert_ir, pack_models):
                    actual, rate = reader.read_wav_mono_f32(path)
                    self.assertEqual(rate, 48000)
                    self.assertEqual(actual, [x / 8388608 for x in samples])

    def test_bank_layout(self):
        ir = struct.pack('<ff', 1.0, -0.5)
        bank = pack_models.build_bank([
            ('A' * 40, b'abc', b'12345', None, 7, 42),
            ('Café', b'xyz', None, ir, 9, 0),
        ])
        self.assertEqual(bank[:12], struct.pack('<III', 0x504D414E, 2, 2))
        self.assertEqual(bank[64:96], b'A' * 31 + b'\0')
        self.assertEqual(struct.unpack_from('<8I', bank, 96), (192, 3, 196, 5, 0, 0, 7, 42))
        self.assertEqual(bank[128:160], b'Caf?' + bytes(28))
        self.assertEqual(struct.unpack_from('<8I', bank, 160), (204, 3, 0, 0, 208, 2, 9, 0))
        self.assertEqual(bank[192:], b'abc\0' + b'12345\0\0\0' + b'xyz\0' + ir)
