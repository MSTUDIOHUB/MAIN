//! A Canvas action owns one offline image worker. No shell, workspace scripts,
//! agent runtime, model server or project writes are involved in this path.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};
use tauri::{Emitter, State, WebviewWindow};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::watch,
    time::timeout,
};

const WORKER: &str = include_str!("canvas_image_worker.py");
const PNG_PREFIX: &str = "data:image/png;base64,";
const MAX_BYTES: usize = 16 * 1024 * 1024; // same limit as the Canvas asset store
const MAX_STEPS: u32 = 60;
const WORKER_LIMIT: Duration = Duration::from_secs(30 * 60);
const CANCELED: &str = "CANVAS_IMAGE_CANCELED";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImageRequest {
    job_id: String,
    model_path: PathBuf,
    prompt: String,
    width: u32,
    height: u32,
    steps: Option<u32>,
    seed: u32,
    source_data_url: Option<String>,
    strength: Option<f64>,
}

#[derive(Deserialize, Serialize, Debug)]
struct Receipt {
    width: u32,
    height: u32,
    seed: u32,
    steps: u32,
    model: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImageResult {
    data_url: String,
    #[serde(flatten)]
    receipt: Receipt,
}

// Keep the slot occupied until cancellation has reaped the worker. A late
// cancellation for a different canvas job cannot interrupt the current job.
#[derive(Default)]
pub(crate) struct ImageJobs(Mutex<Option<(String, watch::Sender<bool>)>>);

struct Lease<'a> {
    jobs: &'a ImageJobs,
    canceled: watch::Receiver<bool>,
}

impl ImageJobs {
    fn claim(&self, id: &str) -> Result<Lease<'_>, String> {
        let mut active = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if active.is_some() {
            return Err("CANVAS_IMAGE_BUSY".into());
        }
        let (sender, canceled) = watch::channel(false);
        *active = Some((id.to_owned(), sender));
        Ok(Lease {
            jobs: self,
            canceled,
        })
    }

    fn cancel(&self, id: Option<&str>) -> bool {
        let active = self.0.lock().unwrap_or_else(|e| e.into_inner());
        active.as_ref().is_some_and(|(current, sender)| {
            id.is_none_or(|id| id == current) && sender.send(true).is_ok()
        })
    }

    pub(crate) fn shutdown(&self) {
        self.cancel(None);
    }
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        self.jobs.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

fn worker_error(e: impl std::fmt::Display) -> String {
    format!("CANVAS_IMAGE_WORKER: {e}")
}

fn validate_png(bytes: &[u8]) -> Result<(u32, u32), &'static str> {
    // Cap dimensions before decoding, including for highly compressed images.
    if bytes.len() > MAX_BYTES
        || bytes.len() < 24
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
    {
        return Err("Expected a PNG under 16 MiB");
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if !(1..=8192).contains(&width) || !(1..=8192).contains(&height) || width * height > 4096 * 4096
    {
        return Err("Image dimensions exceed Canvas limits");
    }
    let image = tauri::image::Image::from_bytes(bytes).map_err(|_| "Invalid PNG data")?;
    Ok((image.width(), image.height()))
}

pub(crate) fn decode_canvas_png(data: &str) -> Result<Vec<u8>, String> {
    let body = data
        .strip_prefix(PNG_PREFIX)
        .filter(|s| s.len() <= MAX_BYTES.div_ceil(3) * 4)
        .ok_or("CANVAS_IMAGE_INPUT: Expected a PNG data URL under 16 MiB")?;
    let bytes = STANDARD
        .decode(body)
        .map_err(|_| "CANVAS_IMAGE_INPUT: Invalid base64")?;
    validate_png(&bytes).map_err(|e| format!("CANVAS_IMAGE_INPUT: {e}"))?;
    Ok(bytes)
}

impl ImageRequest {
    fn validate(&self) -> Result<(), String> {
        let with_source = self.source_data_url.is_some();
        let min_steps = if with_source { 2 } else { 1 };
        if self.job_id.trim().is_empty()
            || self.job_id.len() > 128
            || self.prompt.trim().is_empty()
            || self.prompt.len() > 65536
            || [self.width, self.height]
                .iter()
                .any(|side| !(256..=1536).contains(side) || side % 16 != 0)
            || self
                .steps
                .is_some_and(|v| !(min_steps..=MAX_STEPS).contains(&v))
            || self.strength.is_some() != with_source
            || self.strength.is_some_and(|v| !(0.05..=1.0).contains(&v))
        {
            return Err(
                "CANVAS_IMAGE_INPUT: Check prompt, dimensions, steps and redraw strength".into(),
            );
        }
        if !crate::local_models::complete_image_model(&self.model_path) {
            return Err("CANVAS_IMAGE_MODEL: Select a complete local MFLUX model directory".into());
        }
        Ok(())
    }

    fn write_source(&mut self, dir: &Path) -> Result<Option<PathBuf>, String> {
        let Some(data) = self.source_data_url.take() else {
            return Ok(None);
        };
        let bytes = decode_canvas_png(&data)?;
        let target = dir.join("source.png");
        fs::write(&target, bytes).map_err(worker_error)?;
        Ok(Some(target))
    }

    fn result(&self, output: &Path, receipt: Receipt) -> Result<ImageResult, String> {
        let info = output
            .symlink_metadata()
            .map_err(|e| format!("CANVAS_IMAGE_OUTPUT: {e}"))?;
        if !info.is_file() || info.len() > MAX_BYTES as u64 {
            return Err("CANVAS_IMAGE_OUTPUT: Invalid worker image file".into());
        }
        let bytes = fs::read(output).map_err(|e| format!("CANVAS_IMAGE_OUTPUT: {e}"))?;
        let size = validate_png(&bytes).map_err(|e| format!("CANVAS_IMAGE_OUTPUT: {e}"))?;
        if size != (self.width, self.height)
            || size != (receipt.width, receipt.height)
            || receipt.seed != self.seed
            || receipt.model.trim().is_empty()
            || !(1..=MAX_STEPS).contains(&receipt.steps)
            || self.steps.is_some_and(|v| v != receipt.steps)
        {
            return Err(
                "CANVAS_IMAGE_OUTPUT: Worker result differs from the requested image".into(),
            );
        }
        Ok(ImageResult {
            data_url: format!("{PNG_PREFIX}{}", STANDARD.encode(bytes)),
            receipt,
        })
    }
}

struct Prepared {
    request: ImageRequest,
    directory: tempfile::TempDir,
    command: Command,
    input: Vec<u8>,
}

fn prepare(mut request: ImageRequest) -> Result<Prepared, String> {
    request.validate()?;
    let home = crate::user_home_dir()
        .filter(|p| p.is_absolute())
        .ok_or("CANVAS_IMAGE_RUNTIME: No home directory")?;
    // An independent MAIN environment takes priority. Existing Canvas users can
    // reuse an installed runtime without installing or loading any skill package.
    let python = [
        home.join(".local/share/main/mflux/bin/python"),
        home.join(".local/share/local-sprite-studio/mflux/bin/python"),
    ]
    .into_iter()
    .find(|path| path.is_file())
    .ok_or("CANVAS_IMAGE_RUNTIME: Set up the local MFLUX environment")?;
    let mut builder = tempfile::Builder::new();
    builder.prefix("main-canvas-image-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let directory = builder.tempdir().map_err(worker_error)?;
    let dir = directory.path().canonicalize().map_err(worker_error)?;
    let source = request.write_source(&dir)?;
    let input = serde_json::to_vec(&serde_json::json!({
        "modelPath":request.model_path, "prompt":request.prompt,
        "width":request.width, "height":request.height, "steps":request.steps,
        "seed":request.seed, "sourcePath":source, "strength":request.strength,
        "outputPath":dir.join("output.png")
    }))
    .map_err(worker_error)?;
    // The model folder is data only. Keep the fixed venv interpreter path
    // (resolving its symlink would bypass the installed environment).
    let mut command = Command::new(python);
    command
        .args(["-I", "-c", WORKER])
        .current_dir(&dir)
        .env_clear()
        .env("HOME", home)
        .env("TMPDIR", dir)
        .env("LANG", "en_US.UTF-8")
        .env("HF_HUB_OFFLINE", "1")
        .env("TRANSFORMERS_OFFLINE", "1")
        .env("HF_HUB_DISABLE_TELEMETRY", "1")
        .env("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
        .env("TOKENIZERS_PARALLELISM", "false");
    Ok(Prepared {
        request,
        directory,
        command,
        input,
    })
}

#[derive(Deserialize)]
struct Progress {
    step: u32,
    total: u32,
}

async fn read_progress(
    reader: impl AsyncRead + Unpin,
    progress: impl Fn(u32, u32),
) -> Result<Receipt, String> {
    // Only step messages and the final receipt are expected on stdout.
    let mut lines = BufReader::new(reader.take(64 * 1024)).lines();
    let mut last = String::new();
    while let Some(line) = lines.next_line().await.map_err(worker_error)? {
        if let Ok(p) = serde_json::from_str::<Progress>(&line) {
            if (1..=MAX_STEPS).contains(&p.total) && p.step <= p.total {
                progress(p.step, p.total);
            }
        }
        if !line.trim().is_empty() {
            last = line;
        }
    }
    serde_json::from_str(&last).map_err(|_| "CANVAS_IMAGE_OUTPUT: Missing worker receipt".into())
}

async fn run_worker(
    mut command: Command,
    input: Vec<u8>,
    canceled: &mut watch::Receiver<bool>,
    progress: impl Fn(u32, u32),
    limit: Duration,
) -> Result<Receipt, String> {
    if *canceled.borrow() {
        return Err(CANCELED.into());
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(worker_error)?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or("CANVAS_IMAGE_WORKER: Missing stdin")?;
    let stdout = child
        .stdout
        .take()
        .ok_or("CANVAS_IMAGE_WORKER: Missing stdout")?;
    let stderr = child
        .stderr
        .take()
        .ok_or("CANVAS_IMAGE_WORKER: Missing stderr")?;
    let send = async move {
        let written = stdin.write_all(&input).await;
        drop(stdin); // the JSON reader waits for EOF
        written
    };
    // Monitor writing and both output streams, including EOF, under one
    // deadline so even a worker blocked before reading its input is stoppable.
    let response = tokio::select! {
        biased;
        _ = canceled.changed() => Err(CANCELED),
        _ = tokio::time::sleep(limit) => Err("CANVAS_IMAGE_TIMEOUT"),
        io = async { tokio::join!(
            send, read_progress(stdout,progress),
            crate::trusted_execution::capture_bounded_output(stderr, 32 * 1024, "image worker"),
            child.wait()
        ) } => Ok(io),
    };
    let (written, receipt, diagnostics, status) = match response {
        Ok(io) => io,
        Err(reason) => {
            let _ = child.start_kill();
            timeout(crate::trusted_execution::PIPE_DRAIN_TIMEOUT, child.wait())
                .await
                .map_err(|_| worker_error("Worker did not exit"))?
                .map_err(worker_error)?;
            return Err(reason.into());
        }
    };
    let status = status.map_err(worker_error)?;
    if !status.success() {
        let (text, _) = diagnostics.map_err(worker_error)?;
        let last = text
            .lines()
            .rev()
            .find(|s| !s.trim().is_empty())
            .unwrap_or_default();
        return Err(worker_error(format!(
            "{status} {}",
            last.chars().take(1024).collect::<String>()
        )));
    }
    written.map_err(worker_error)?;
    receipt
}

async fn generate(
    jobs: &ImageJobs,
    request: ImageRequest,
    progress: impl Fn(u32, u32),
) -> Result<ImageResult, String> {
    let mut lease = jobs.claim(&request.job_id)?;
    let Prepared {
        request,
        directory,
        command,
        input,
    } = tokio::task::spawn_blocking(move || prepare(request))
        .await
        .map_err(worker_error)??;
    let receipt = run_worker(command, input, &mut lease.canceled, progress, WORKER_LIMIT).await?;
    let result = tokio::task::spawn_blocking(move || {
        request.result(&directory.path().join("output.png"), receipt)
    })
    .await
    .map_err(worker_error)??;
    if *lease.canceled.borrow() {
        return Err(CANCELED.into());
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn generate_canvas_image(
    window: WebviewWindow,
    jobs: State<'_, ImageJobs>,
    request: ImageRequest,
) -> Result<ImageResult, String> {
    if window.label() != "main" {
        return Err("CANVAS_IMAGE_INPUT: Desktop only".into());
    }
    let job_id = request.job_id.clone();
    generate(&jobs, request, |step, total| {
        let _ = window.emit(
            "canvas-image-progress",
            serde_json::json!({
                "jobId":job_id, "step":step,"total":total
            }),
        );
    })
    .await
}

#[tauri::command]
pub(crate) fn cancel_canvas_image(
    window: WebviewWindow,
    jobs: State<'_, ImageJobs>,
    job_id: String,
) -> bool {
    window.label() == "main" && jobs.cancel(Some(&job_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PNG: &[u8] = include_bytes!("../icons/128x128@2x.png");

    fn request() -> ImageRequest {
        serde_json::from_value(json!({
            "jobId": "canvas-1", "modelPath": "/missing", "prompt": "art", "width": 256,
            "height": 256, "seed": 123, "steps": 4
        }))
        .unwrap()
    }

    fn model_fixture(root: &Path) {
        for part in ["transformer", "text_encoder", "vae"] {
            let dir = root.join(part);
            fs::create_dir(&dir).unwrap();
            fs::write(
                dir.join("model.safetensors.index.json"),
                json!({
                    "metadata":{"mflux_version":"test"}, "weight_map":{"a":"weights.safetensors"}
                })
                .to_string(),
            )
            .unwrap();
            fs::write(dir.join("weights.safetensors"), [0; 10]).unwrap();
        }
        fs::create_dir(root.join("tokenizer")).unwrap();
        for file in [
            "README.md",
            "tokenizer/tokenizer.json",
            "tokenizer/tokenizer_config.json",
        ] {
            fs::write(root.join(file), "fixture").unwrap();
        }
    }

    #[test]
    fn checks_selected_weights_and_render_settings_before_dispatch() {
        let mut req = request();
        let temp = tempfile::tempdir().unwrap();
        req.model_path = temp.path().to_owned();
        assert!(req
            .validate()
            .unwrap_err()
            .starts_with("CANVAS_IMAGE_MODEL"));
        model_fixture(temp.path());
        req.validate().unwrap();
        req.width = 385;
        assert!(req.validate().is_err());
        req.width = 384;
        req.steps = Some(1);
        req.validate().unwrap();
        req.source_data_url = Some(format!("{PNG_PREFIX}{}", STANDARD.encode(PNG)));
        req.strength = Some(0.3);
        assert!(req.validate().is_err());
        req.steps = Some(2);
        req.validate().unwrap();
        req.strength = Some(0.0);
        assert!(req.validate().is_err());
        req.strength = Some(1.0);
        fs::remove_file(temp.path().join("vae/weights.safetensors")).unwrap();
        assert!(req
            .validate()
            .unwrap_err()
            .starts_with("CANVAS_IMAGE_MODEL"));
    }

    #[test]
    fn source_must_be_a_size_bounded_decodable_png() {
        let temp = tempfile::tempdir().unwrap();
        let mut req = request();
        for data in [
            "/tmp/input.png",
            "file:///tmp/image.png",
            "data:image/png;base64,AAAA",
        ] {
            req.source_data_url = Some(data.into());
            assert!(req.write_source(temp.path()).is_err());
        }
        let mut huge = PNG.to_vec();
        huge[16..20].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(validate_png(&huge).is_err());
        assert!(validate_png(&PNG[..32]).is_err());
        assert!(fs::read_dir(temp.path()).unwrap().next().is_none());
        req.source_data_url = Some(format!("{PNG_PREFIX}{}", STANDARD.encode(PNG)));
        let source = req.write_source(temp.path()).unwrap().unwrap();
        assert_eq!(source, temp.path().join("source.png"));
        assert_eq!(fs::read(source).unwrap(), PNG);
    }

    #[test]
    fn result_requires_matching_receipt_and_pixels() {
        let req = request();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("output.png");
        let receipt = || Receipt {
            width: 256,
            height: 256,
            seed: 123,
            steps: 4,
            model: "fixture".into(),
        };
        fs::write(&path, include_bytes!("../icons/32x32.png")).unwrap();
        assert!(req.result(&path, receipt()).is_err());
        fs::write(&path, PNG).unwrap();
        assert!(req
            .result(
                &path,
                Receipt {
                    seed: 1,
                    ..receipt()
                }
            )
            .is_err());
        let output = serde_json::to_value(req.result(&path, receipt()).unwrap()).unwrap();
        assert_eq!(output["steps"], 4);
        assert_eq!(
            output["dataUrl"],
            format!("{PNG_PREFIX}{}", STANDARD.encode(PNG))
        );
    }

    #[test]
    fn stale_cancel_cannot_release_or_interrupt_the_next_job() {
        let jobs = ImageJobs::default();
        let first = jobs.claim("one").unwrap();
        assert!(!jobs.cancel(Some("different")));
        assert!(!*first.canceled.borrow());
        assert!(jobs.cancel(Some("one")));
        assert!(*first.canceled.borrow());
        assert!(jobs.claim("two").is_err());
        drop(first);
        let second = jobs.claim("two").unwrap();
        assert!(!jobs.cancel(Some("one")));
        assert!(!*second.canceled.borrow());
        jobs.shutdown();
        assert!(*second.canceled.borrow());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn supervises_output_cancel_and_timeout_without_inference() {
        let jobs = ImageJobs::default();
        let mut lease = jobs.claim("echo").unwrap();
        let input = b"{\"step\":2,\"total\":1}\n{\"step\":1,\"total\":2}\n{\"width\":256,\"height\":256,\"seed\":99,\"steps\":2,\"model\":\"fixture\"}\n";
        let updates = Mutex::new(Vec::new());
        let receipt = run_worker(
            Command::new("/bin/cat"),
            input.to_vec(),
            &mut lease.canceled,
            |step, total| updates.lock().unwrap().push((step, total)),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(receipt.seed, 99);
        assert_eq!(*updates.lock().unwrap(), vec![(1, 2)]);
        for cancel in [false, true] {
            let mut sleep = Command::new("/bin/sleep");
            sleep.arg("15");
            let process = run_worker(
                sleep,
                vec![],
                &mut lease.canceled,
                |_, _| {},
                if cancel {
                    Duration::from_secs(2)
                } else {
                    Duration::from_millis(50)
                },
            );
            let (result, _) = tokio::join!(process, async {
                if cancel {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    assert!(jobs.cancel(Some("echo")));
                }
            });
            assert_eq!(
                result.unwrap_err(),
                if cancel {
                    CANCELED
                } else {
                    "CANVAS_IMAGE_TIMEOUT"
                }
            );
        }
    }

    /// Explicit one-shot verification with local weights. No network or model management.
    #[tokio::test]
    #[ignore = "Runs the locally configured MFLUX worker using a caller-provided request and new output path"]
    async fn local_model_smoke() {
        use std::io::Write;
        let input =
            std::env::var_os("MAIN_CANVAS_IMAGE_TEST_REQUEST").expect("Set request JSON path");
        let output = std::env::var_os("MAIN_CANVAS_IMAGE_TEST_OUTPUT").expect("Set a new PNG path");
        assert!(!Path::new(&output).exists());
        let req: ImageRequest = serde_json::from_slice(&fs::read(input).unwrap()).unwrap();
        let result = generate(&ImageJobs::default(), req, |step, total| {
            eprintln!("image {step}/{total}")
        })
        .await
        .unwrap();
        let png = STANDARD
            .decode(result.data_url.strip_prefix(PNG_PREFIX).unwrap())
            .unwrap();
        fs::File::create_new(output)
            .unwrap()
            .write_all(&png)
            .unwrap();
        eprintln!("{}", serde_json::to_string(&result.receipt).unwrap());
    }
}
