"""One offline MFLUX job. Embedded by canvas_image.rs and run via python -I -c."""

import json
import os
import sys
import threading
from contextlib import ExitStack, contextmanager
from pathlib import Path


def offline(event, _args):
    if event in {
        "socket.connect", "socket.getaddrinfo", "socket.sendto", "socket.sendmsg",
        "os.system", "os.exec", "os.posix_spawn", "os.spawn", "os.fork",
        "os.forkpty", "subprocess.Popen",
    }:
        raise PermissionError(f"Local image generation blocked {event}.")


@contextmanager
def image_lock():
    # Coordinate local jobs without requiring a skill installation. Also honour
    # the legacy lock when an independent renderer is already installed.
    import fcntl

    folder = Path.home() / ".local/share/main"
    folder.mkdir(exist_ok=True, parents=True)
    legacy = folder.parent / "local-sprite-studio"
    with ExitStack() as locks:
        for directory in [folder] + ([legacy] if legacy.is_dir() else []):
            lock = locks.enter_context((directory / "exchange.lock").open("a"))
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise RuntimeError("Another local image job is running. Retry after it finishes.") from exc
        yield


def validate_weights(directory):
    from safetensors import safe_open

    for component in ("transformer", "text_encoder", "vae"):
        root = directory / component
        index = root / "model.safetensors.index.json"
        if not index.is_file() or index.stat().st_size > 8 * 1024 * 1024:
            raise ValueError(f"Missing or invalid {component} index. Finish downloading the image model.")
        weights = json.loads(index.read_bytes()).get("weight_map")
        if not isinstance(weights, dict) or not weights:
            raise ValueError(f"Empty image model index for {component}.")
        shards = {}
        for name, shard in weights.items():
            if not isinstance(shard, str) or Path(shard).name != shard or not shard.endswith(".safetensors"):
                raise ValueError(f"Invalid shard name in {component} index.")
            shards.setdefault(shard, set()).add(name)
        for shard, keys in shards.items():
            try:
                with safe_open(str(root / shard), framework="numpy") as file:
                    if keys.issubset(file.keys()):
                        continue
            except Exception as exc:
                raise ValueError(f"Missing or incomplete image weights in {component}/{shard}.") from exc
            raise ValueError(f"Image weights do not match the index in {component}/{shard}.")


def model_config(directory):
    from huggingface_hub import ModelCard
    from mflux.models.common.config import ModelConfig

    readme = directory / "README.md"
    if not readme.is_file():
        raise ValueError("Missing README.md. Restore the original MFLUX model card.")
    card = ModelCard.load(readme).data
    base = str(card.get("base_model", "")).split("/")[-1].lower()
    if card.get("library_name") == "mflux":
        for config in (ModelConfig.z_image(), ModelConfig.z_image_turbo()):
            if base in config.aliases:
                return config
    raise ValueError("This image worker supports local MFLUX Z-Image and Z-Image Turbo weights.")


def check_prompt(directory, prompt):
    """Measure the actual language tokenizer's input before MFLUX can truncate it."""
    from mflux.models.common.tokenizer import TokenizerLoader
    from mflux.models.z_image.weights.z_image_weight_definition import ZImageWeightDefinition

    for name in ("tokenizer.json", "tokenizer_config.json"):
        if not (directory / "tokenizer" / name).is_file():
            raise ValueError(f"Missing local tokenizer/{name}. Finish downloading the image model.")
    encoders = TokenizerLoader.load_all(
        definitions=ZImageWeightDefinition.get_tokenizers(), model_path=str(directory)
    )
    for encoder in encoders.values():
        text = prompt
        if encoder.template:
            text = encoder.template.format(prompt)
        elif encoder.use_chat_template:
            text = encoder.tokenizer.apply_chat_template(
                [{"role": "user", "content": prompt}], tokenize=False,
                add_generation_prompt=True, **encoder.chat_template_kwargs,
            )
        tokens = encoder.tokenizer(text, truncation=False, add_special_tokens=encoder.add_special_tokens)
        count = len(tokens["input_ids"])
        if count > encoder.max_length:
            raise ValueError(
                f"The image prompt uses {count} tokens including its template. "
                f"Shorten it to fit {encoder.max_length} tokens."
            )


def retention(strength, steps):
    # Canvas specifies redraw amount. MFLUX skips floor(steps * image_strength)
    # denoising steps. Preserve at least one reference step and one denoising step.
    if steps < 2:
        raise ValueError("Image-to-image generation needs at least two steps.")
    if not isinstance(strength, (int, float)) or isinstance(strength, bool) or not 0.05 <= strength <= 1:
        raise ValueError("Choose a redraw amount between 5% and 100%.")
    return max(1 / steps, 1 - strength)


def prepare_source(path, size):
    from PIL import Image, ImageOps

    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise ValueError("The source image is unavailable. Select it again.")
    with Image.open(path, formats=["PNG"]) as image:
        if image.width * image.height > 4096 * 4096:
            raise ValueError("The source image is too large. Resize it to 16 megapixels or less.")
        image.load()
        if image.size == size:
            return path
        # MFLUX stretches inputs that differ from the requested dimensions.
        fitted = path.with_name("fitted.png")
        with fitted.open("xb") as stream:
            ImageOps.fit(image.convert("RGBA"), size, method=Image.Resampling.LANCZOS).save(stream, "PNG")
        return fitted


class Progress:
    def call_in_loop(self, t, config, latents, **_kwargs):
        import mlx.core as mx

        mx.eval(latents)
        start = config.init_time_step
        print(json.dumps({"step": t - start + 1, "total": config.num_inference_steps - start}), flush=True)


def generate(job):
    import mlx.core as mx
    from mflux.cli.defaults.defaults import model_inference_steps
    from mflux.models.common.vae.tiling_config import TilingConfig
    from mflux.models.z_image import ZImage
    from tqdm import tqdm

    # One process per job. A multiprocessing lock would spawn a resource tracker.
    tqdm.set_lock(threading.RLock())
    # This worker renders a single image and then exits. Free unused Metal buffers
    # instead of holding memory for another image.
    mx.set_cache_limit(0)

    directory, target = Path(job["modelPath"]), Path(job["outputPath"])
    if not directory.is_absolute() or not directory.is_dir():
        raise ValueError("Select a complete local MFLUX image model folder.")
    if not target.is_absolute() or target.exists() or target.is_symlink():
        raise ValueError("Choose a new temporary output file.")
    config = model_config(directory)
    steps = job.get("steps")
    if steps is None:
        steps = model_inference_steps(config.aliases[0])
    width, height, seed, prompt = job["width"], job["height"], job["seed"], job["prompt"]
    if any(type(n) is not int or not 256 <= n <= 1536 or n % 16 for n in (width, height)):
        raise ValueError("Image dimensions must be multiples of 16 between 256 and 1536.")
    if type(steps) is not int or not 1 <= steps <= 60 or type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("Choose 1–60 inference steps and an unsigned 32-bit seed.")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("Enter an image description.")
    options = {}
    if job.get("sourcePath") is not None:
        options["image_strength"] = retention(job.get("strength"), steps)
        options["image_path"] = prepare_source(Path(job["sourcePath"]), (width, height))
    elif job.get("strength") is not None:
        raise ValueError("Select a source image to use a redraw amount.")

    validate_weights(directory)
    check_prompt(directory, prompt)
    model = ZImage(model_config=config, model_path=str(directory))
    if options:
        # Bound the input VAE's peak memory using MFLUX's overlapping tiles.
        model.tiling_config = TilingConfig()
    model.callbacks.register(Progress())
    result = model.generate_image(
        seed=seed, prompt=prompt, width=width, height=height, num_inference_steps=steps, **options
    )
    if result.image.size != (width, height):
        raise ValueError("Unexpected output dimensions from the local image model.")
    # Do not embed the prompt or local file paths in the exported PNG.
    with target.open("xb") as stream:
        result.image.save(stream, format="PNG")
    return {"width": width, "height": height, "seed": seed, "steps": steps, "model": config.aliases[0]}


if __name__ == "__main__":
    sys.addaudithook(offline)
    os.environ.update(
        HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
        HF_HUB_DISABLE_IMPLICIT_TOKEN="1", TOKENIZERS_PARALLELISM="false",
    )
    try:
        with image_lock():
            response = generate(json.load(sys.stdin))
        print(json.dumps(response), flush=True)
    except ImportError as exc:
        sys.exit(f"The Canvas image environment needs a compatible MFLUX installation. {exc}")
    except Exception as exc:
        sys.exit(f"Local image generation failed. {exc}")
