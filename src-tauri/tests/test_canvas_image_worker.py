"""Run using the MFLUX venv's python -IB. No model weights or server needed."""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import canvas_image_worker as worker


class CanvasImageWorkerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_worker_disallows_network_and_subprocesses(self):
        for event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "os.exec",
                      "os.system", "os.posix_spawn", "subprocess.Popen"):
            with self.assertRaises(PermissionError):
                worker.offline(event, ())

    @unittest.skipUnless(os.name == "posix", "local MFLUX uses POSIX file locks")
    def test_lock_is_shared_and_released_even_on_error(self):
        with patch.object(Path, "home", return_value=self.root):
            with self.assertRaisesRegex(RuntimeError, "job is running"):
                with worker.image_lock(), worker.image_lock():
                    self.fail("Concurrent model loads must be rejected")
            with worker.image_lock():
                self.assertTrue((self.root / ".local/share/main/exchange.lock").exists())
            legacy = self.root / ".local/share/local-sprite-studio"
            self.assertFalse(legacy.exists())
            legacy.mkdir()
            with worker.image_lock():
                self.assertTrue((legacy / "exchange.lock").exists())

    def test_source_is_retained_and_at_least_one_denoising_step_runs(self):
        for steps in range(2, 61):
            amounts = [worker.retention(n / 100, steps) for n in range(5, 101)]
            self.assertEqual(amounts, sorted(amounts, reverse=True))
            for retention in amounts:
                # MFLUX Config.init_time_step returns 0 when image_strength is 0.
                self.assertGreater(retention, 0)
                self.assertLess(max(1, int(steps * retention)), steps)
        for invalid in (None, True, 0, 1.01):
            with self.assertRaises(ValueError):
                worker.retention(invalid, 9)
        with self.assertRaises(ValueError):
            worker.retention(0.5, 1)

    def test_same_aspect_and_center_fit_do_not_modify_the_input(self):
        from PIL import Image

        source = self.root / "source.png"
        image = Image.new("RGB", (400, 200), "black")
        image.paste("white", (100, 0, 300, 200))
        image.save(source)
        before = source.read_bytes()
        self.assertEqual(worker.prepare_source(source, image.size), source)
        with Image.open(worker.prepare_source(source, (200, 200))) as fitted:
            self.assertEqual(fitted.size, (200, 200))
            self.assertEqual(fitted.getextrema()[0], (255, 255))
        self.assertEqual(before, source.read_bytes())

    def test_index_cannot_escape_model_or_claim_nonexistent_weights(self):
        import numpy as np
        from safetensors.numpy import save_file

        file = self.root / "transformer/model.safetensors.index.json"
        file.parent.mkdir()
        save_file({"one": np.zeros(4)}, file.parent / "part.safetensors")
        for shard in ("part.safetensors", "../part.safetensors", "file.bin", "absent.safetensors"):
            file.write_text(json.dumps({"weight_map": {"different": shard}}))
            with self.assertRaises(ValueError):
                worker.validate_weights(self.root)

    def test_no_model_needed_to_reject_overlong_prompt(self):
        from mflux.models.common.tokenizer import TokenizerLoader

        folder = self.root / "tokenizer"
        folder.mkdir()
        for name in ("tokenizer.json", "tokenizer_config.json"):
            (folder / name).touch()

        class Encoder:
            template, max_length, add_special_tokens = "<{}>", 5, True

            @staticmethod
            def tokenizer(text, **kwargs):
                self.assertFalse(kwargs["truncation"])
                return {"input_ids": list(text)}

        with patch.object(TokenizerLoader, "load_all", return_value={"encoder": Encoder()}):
            worker.check_prompt(self.root, "abc")
            with self.assertRaisesRegex(ValueError, "6 tokens"):
                worker.check_prompt(self.root, "abcd")

    def test_real_mflux_schedule_and_relative_progress(self):
        import mlx.core as mx
        from mflux.models.common.config import ModelConfig
        from mflux.models.common.config.config import Config

        config = Config(model_config=ModelConfig.z_image_turbo(), num_inference_steps=9,
                        image_path=self.root / "source.png", image_strength=worker.retention(0.47, 9))
        capture = io.StringIO()
        with contextlib.redirect_stdout(capture):
            worker.Progress().call_in_loop(t=config.init_time_step, config=config, latents=mx.zeros(1))
        self.assertEqual(json.loads(capture.getvalue()), {"step": 1, "total": 5})


if __name__ == "__main__":
    unittest.main()
